import * as scheduler from 'node-schedule';
import * as fetch from 'node-fetch';
import { IssuerAccounts } from './issuerAccounts';
import { LedgerData } from './ledgerData';
import { Client, LedgerDataRequest, LedgerRequest } from 'xrpl';
import { NftIssuerAccounts } from './nftIssuerAccounts';
import { SupplyInfo } from './supplyInfo';
import { SCHEDULE_MINUTE, XRPL_NODE_URL, LEDGER_REQUEST_TIMEOUT_SECONDS, HTTP_TIMEOUT_MS, LEDGER_RETRY_DELAYS_SECONDS } from './util/config';
import { XrplClient } from 'xrpl-client';
import { unlinkSync, writeFileSync } from 'fs';
import { DATA_PATH } from './util/config';
import { AdaptedLedgerObject } from './util/types';
import { discardStagedFiles, publishStagedFiles } from './util/fileStore';

require("log-timestamp");

//one page of the ledger, loaded in binary and in JSON format
interface LedgerPage {
    ledger_index: number,
    //where the next page starts. Not set on the last page
    marker: unknown,
    //the objects in binary format. Each one has the same object in JSON format as "parsed"
    binaryState: AdaptedLedgerObject[],
    jsonState: any[]
}

export class LedgerScanner {

    private static _instance: LedgerScanner;

    //number of ledger objects requested per page. A node only sends that many to an admin connection
    static readonly PAGE_LIMIT = 10000;
    //the scan waits this long at its end for kyc lookups which are still running
    static readonly MAX_WAIT_FOR_KYC_MS = 30000;

    private isRunning:boolean = false;
    private failedToScheduleCount: number = 0;

    //counts the scans. Page requests of an older scan stop when they see that a new number is set
    private scanNumber: number = 0;

    //a node answers the requests of one connection one after the other.
    //So the binary and the JSON format of a page are requested on two connections, to get them at the same time
    private xrpljsClient:XrplClient;
    private xrpljsClientJson:XrplClient;

    private ledger_index: number;
    private ledger_date: string;
    private ledger_time_ms: number;
    private ledger_hash: string;

    private issuerAccount:IssuerAccounts;
    private ledgerData:LedgerData;
    private nftIssuerAccounts: NftIssuerAccounts;
    private supplyInfo: SupplyInfo;

    private constructor() {}

    public static get Instance(): LedgerScanner
    {
        // Do you need arguments? Make it a regular static method instead.
        return this._instance || (this._instance = new this());
    }

    public async init(): Promise<void> {
        this.issuerAccount = IssuerAccounts.Instance;
        this.ledgerData = LedgerData.Instance;
        this.nftIssuerAccounts = NftIssuerAccounts.Instance;
        this.supplyInfo = SupplyInfo.Instance;

        await this.issuerAccount.init();
        await this.supplyInfo.init();

        await this.runScan();

        //check if we can start right now
        let currentDate = new Date();
        currentDate.setSeconds(0);
        currentDate.setMilliseconds(0);

        let diff = currentDate.getMinutes() - SCHEDULE_MINUTE;

        if(diff >=1 && diff < 15) //only start if withing the first 15 minutes of schedule
          await this.runScan();

        scheduler.scheduleJob("readIssuedToken", {minute: (SCHEDULE_MINUTE+1)}, () => this.scheduleLoadingIssuerData());
        console.log("started ledger scan schedule. Waiting now.");
    }

    async scheduleLoadingIssuerData(): Promise<void> {
      //only let the tool run when it is currently NOT running or else weird stuff happens!
      if(!this.isRunning) {
        this.failedToScheduleCount = 0;

        await this.runScan();
      } else {
        this.failedToScheduleCount++
        console.log("LEDGER SCAN ALREADY RUNNING!");

        if(this.failedToScheduleCount > 1) { //allow 2h of stuckness
          console.log("seems like the ledger scan is stuck. resetting and starting again.");
          process.exit(0);
        }
      }
    }

    /**
     * Runs one scan. The collected data (several GB) is always released afterwards,
     * no matter if the scan worked or not. It is not needed anymore when the files are written.
     */
    private async runScan(): Promise<boolean> {
      this.isRunning = true;

      try {
        let success:boolean = await this.readLedgerData();

        if(success) {
          console.log("loading ledger data successfull.")
        } else {
          console.log("loading ledger data not successfull.")
        }

        return success;
      } catch(err) {
        console.log(err);
        console.log("not cought error when running the scan. stopping.")

        return false;
      } finally {
        //page requests which are still on their way belong to no scan anymore
        this.scanNumber++;

        this.clearScanData();

        //start garbage collection!
        if (global.gc) {
          global.gc();
        } else {
            console.log('Garbage collection unavailable.  Pass --expose-gc when launching node to enable forced garbage collection.');
        }

        this.isRunning = false;
      }
    }

    private clearScanData(): void {
      this.issuerAccount.clearIssuer();
      this.nftIssuerAccounts.clearData();
      this.ledgerData.clearLedgerData();
      this.supplyInfo.clearSupplyInfo();
    }

    /**
     * Reads all objects of one ledger, page by page, and writes the result files.
     * Returns true if the files were written and published. In all other cases the files of the last scan stay as they are.
     */
    public async readLedgerData(): Promise<boolean> {
      let scanNumber:number = ++this.scanNumber;

      this.clearScanData();
      this.setLedgerCloseTime(null)
      this.setLedgerCloseTimeMs(null);
      this.setLedgerIndex(null);
      this.setLedgerHash(null);

      try {
        //no ledger index given. resolve latest ledger at exact matching time!
        let ledgerIndex:number = await this.resolveLedgerIndexToScan();

        let page:LedgerPage = await this.loadPageWithRetries(scanNumber, ledgerIndex, null);

        if(!page)
          return false;

        //all pages have to come from the same ledger as the first page
        ledgerIndex = page.ledger_index;

        while(true) {
          //request the next page already now: the node prepares it while this page is processed here
          let nextPage:Promise<LedgerPage> = page.marker != null ? this.loadPageWithRetries(scanNumber, ledgerIndex, page.marker) : null;

          if(nextPage) {
            //let the requests leave before the processor is busy with this page
            await new Promise(resolve => setImmediate(resolve));
          }

          try {
            //console.time("resolveLedgerData binary");
            await this.ledgerData.resolveLedgerData(page.binaryState);
            //console.timeEnd("resolveLedgerData binary");

            //console.time("resolveIssuerToken");
            await this.issuerAccount.resolveIssuerToken(page.jsonState);
            //console.timeEnd("resolveIssuerToken");

            await this.nftIssuerAccounts.resolveNFToken(page.jsonState);

            await this.supplyInfo.collectSupplyInfo(page.binaryState);
          } catch(err) {
            //the data of this page is already (partly) counted. Reading the page again would count it twice, so stop this scan without saving.
            console.log("error while processing a page. stopping this scan. nothing was saved.");
            console.log(err);

            return false;
          }

          //only a valid page without a marker is the end of the ledger
          if(!nextPage)
            break;

          page = await nextPage;

          if(!page)
            return false;
        }

        console.log("ALL DONE!");
        console.log("issuer size: " + this.issuerAccount.getIssuer().size);
        console.log("nft size: " + this.nftIssuerAccounts.getNFTMap().size);
        console.log("nft offer size: " + this.nftIssuerAccounts.getNFTOfferMap().size);

        //the "ledger" command and the files below must use the ledger that was really scanned
        let ledgerInfo:any = await this.loadLedgerInfo(ledgerIndex);

        if(!ledgerInfo) {
          throw "invalid ledger response";
        }

        this.setLedgerIndex(ledgerIndex);
        this.setLedgerHash(ledgerInfo.ledger_hash);
        this.setLedgerCloseTime(ledgerInfo.ledger.close_time_human);
        this.setLedgerCloseTimeMs(ledgerInfo.ledger.close_time);

        this.ledgerData.setCurrentLedgerIndex(ledgerIndex);
        this.ledgerData.setCurrentLedgerHash(ledgerInfo.ledger_hash);
        this.ledgerData.setCurrentLedgerCloseTime(ledgerInfo.ledger.close_time_human);
        this.ledgerData.setCurrentLedgerCloseTimeMs(ledgerInfo.ledger.close_time);

        this.supplyInfo.setCurrentLedgerIndex(ledgerIndex);
        this.supplyInfo.setCurrentLedgerCloseTime(ledgerInfo.ledger.close_time_human);

        this.issuerAccount.setCurrentLedgerIndex(ledgerIndex);
        this.issuerAccount.setCurrentLedgerHash(ledgerInfo.ledger_hash);
        this.issuerAccount.setCurrentLedgerCloseTime(ledgerInfo.ledger.close_time_human);
        this.issuerAccount.setCurrentLedgerCloseTimeMs(ledgerInfo.ledger.close_time);

        this.nftIssuerAccounts.setCurrentLedgerIndex(ledgerIndex);
        this.nftIssuerAccounts.setCurrentLedgerHash(ledgerInfo.ledger_hash);
        this.nftIssuerAccounts.setCurrentLedgerCloseTime(ledgerInfo.ledger.close_time_human);
        this.nftIssuerAccounts.setCurrentLedgerCloseTimeMs(ledgerInfo.ledger.close_time);

        //the numbers of the scan are checked before anything is written. An error here stops the scan
        this.ledgerData.applyExactTotals();
        this.supplyInfo.calculateSupply(ledgerInfo.ledger.total_coins);

        //the kyc status of new issuers is resolved in the background. Give the last ones a moment to finish
        await this.issuerAccount.waitForKycLookups(LedgerScanner.MAX_WAIT_FOR_KYC_MS);

        //step 1: write all files under a temporary name. If one of them fails, the files of the last scan stay as they are
        await this.ledgerData.saveLedgerDataToFS();

        await this.supplyInfo.saveSupplyInfoToFS();

        //always save resolved user names to file system to make restart of server much faster
        //await this.issuerAccount.saveBithompNamesToFS();
        await this.issuerAccount.saveKycDataToFS();
        await this.issuerAccount.saveIssuerDataToFS();

        await this.nftIssuerAccounts.saveNFTDataToFS();

        //step 2: all files are written completely. Replace the old files by the new ones
        writeFileSync(DATA_PATH+"processing", "true");

        publishStagedFiles();

        /**
        //trigger online delete
        let canDeleteResponse = await this.xrpljsClient.request({
          command: 'can_delete',
          can_delete: 'now'
        });

        console.log(JSON.stringify(canDeleteResponse));
        **/

        //remove processing file to signal that files can be read again.
        unlinkSync(DATA_PATH+"processing");

        console.log("all files of ledger " + ledgerIndex + " are published.");

        return true;

      } catch(err) {
        console.log("error while scanning the ledger. the files of this scan are not published.")
        console.log(err);

        //remove the temporary files which were written so far
        discardStagedFiles();

        return false;
      }
    }

    /**
     * The ledger which was the latest one at the scheduled time. null if it can not be resolved, then the latest validated ledger is scanned.
     */
    private async resolveLedgerIndexToScan(): Promise<number> {
      let ledgerIndex:number = null;

      try {
        let time = new Date();
        time.setMinutes(SCHEDULE_MINUTE);
        time.setSeconds(0);
        time.setMilliseconds(0);

        console.log("getting ledger index with:")
        console.log("https://xrpldata.inftf.org/v1/ledgers/ledger_index?date="+time.toISOString());

        let ledgerResponse = await fetch.default("https://xrpldata.inftf.org/v1/ledgers/ledger_index?date="+time.toISOString(), {signal: AbortSignal.timeout(HTTP_TIMEOUT_MS)});

        if(ledgerResponse && ledgerResponse.ok) {
          let responseJson:any = await ledgerResponse.json();

          console.log("got response:")
          console.log(JSON.stringify(responseJson));

          if(responseJson && responseJson.ledger_index && typeof(responseJson.ledger_index) === "number") {
            ledgerIndex = responseJson.ledger_index;
            console.log("set ledger index to: " + ledgerIndex);

            let tmpClient = new Client(XRPL_NODE_URL);

            try {
              await tmpClient.connect();
              //check if the node has the ledger
              let ledger_info_request:LedgerRequest = {
                command: 'ledger',
                ledger_index: ledgerIndex,
                full: false,
                expand: false
              }

              let ledger_info_response = await tmpClient.request(ledger_info_request);

              if(!ledger_info_response || !ledger_info_response.result || ledger_info_response.result.ledger_index != ledgerIndex) {
                ledgerIndex = null;
              }
            } finally {
              //always close the temporary connection again
              try {
                await tmpClient.disconnect();
              } catch(err) {
                console.log(err);
              }
            }
          }
        }
      } catch(err) {
        console.log("cannot read ledger index or ledger index too old. use 'validated'!");
        ledgerIndex = null;
      }

      return ledgerIndex;
    }

    private createClient(): XrplClient {
      let client = new XrplClient(XRPL_NODE_URL);

      try {
        client.on('error', error => {
          console.log(error);
        });
      } catch(err) {
        console.log(err);
      }

      console.log("connected: " + JSON.stringify(client.getState()));

      return client;
    }

    private getBinaryClient(): XrplClient {
      if(!this.xrpljsClient)
        this.xrpljsClient = this.createClient();

      return this.xrpljsClient;
    }

    private getJsonClient(): XrplClient {
      if(!this.xrpljsClientJson)
        this.xrpljsClientJson = this.createClient();

      return this.xrpljsClientJson;
    }

    /**
     * Loads one page. A failed request is sent again after a waiting time (LEDGER_RETRY_DELAYS_SECONDS),
     * so a short problem of the node does not cost the whole scan.
     * Returns null when the page could not be loaded. Never throws an error.
     */
    private async loadPageWithRetries(scanNumber:number, ledgerIndex:number, marker:unknown): Promise<LedgerPage> {
      try {
        for(let attempt = 0; ; attempt++) {
          try {
            return await this.loadPage(ledgerIndex, marker);
          } catch(err) {
            console.log("err retrieving data.")
            console.log(err);
          }

          if(scanNumber != this.scanNumber) {
            //the scan was stopped in the meantime
            return null;
          }

          if(attempt >= LEDGER_RETRY_DELAYS_SECONDS.length) {
            console.log("giving up for this request.");
            return null;
          }

          console.log("trying again with same marker in " + LEDGER_RETRY_DELAYS_SECONDS[attempt] + " seconds.");
          await new Promise(resolve => setTimeout(resolve, LEDGER_RETRY_DELAYS_SECONDS[attempt] * 1000));

          if(scanNumber != this.scanNumber)
            return null;
        }
      } catch(err) {
        console.log(err);
        return null;
      }
    }

    /**
     * Loads one page in binary format (for the exact size of the objects) and in JSON format (for their content).
     * Throws an error if the page can not be loaded or if both formats do not contain the same objects.
     */
    private async loadPage(ledgerIndex:number, marker:unknown): Promise<LedgerPage> {
      let ledger_data_command_binary:LedgerDataRequest = {
        command: "ledger_data",
        limit: LedgerScanner.PAGE_LIMIT,
        binary: true
      }

      let ledger_data_command_json:LedgerDataRequest = {
        command: "ledger_data",
        limit: LedgerScanner.PAGE_LIMIT,
        binary: false
      }

      if(marker)
        ledger_data_command_binary.marker = ledger_data_command_json.marker = marker;

      let messageBinary:any;
      let messageJson:any;

      if(ledgerIndex && typeof(ledgerIndex) === "number") {
        //the ledger is known, so both formats can be requested at the same time
        ledger_data_command_binary.ledger_index = ledger_data_command_json.ledger_index = ledgerIndex;

        [messageBinary, messageJson] = await Promise.all([
          this.getBinaryClient().send(ledger_data_command_binary, {timeoutSeconds: LEDGER_REQUEST_TIMEOUT_SECONDS}),
          this.getJsonClient().send(ledger_data_command_json, {timeoutSeconds: LEDGER_REQUEST_TIMEOUT_SECONDS})
        ]);

        this.checkLedgerDataResponse(messageBinary);
      } else {
        //first page of the latest validated ledger: the binary answer tells which ledger that is
        ledger_data_command_binary.ledger_index = "validated";

        messageBinary = await this.getBinaryClient().send(ledger_data_command_binary, {timeoutSeconds: LEDGER_REQUEST_TIMEOUT_SECONDS});

        this.checkLedgerDataResponse(messageBinary);

        ledger_data_command_json.ledger_index = messageBinary.ledger_index;

        messageJson = await this.getJsonClient().send(ledger_data_command_json, {timeoutSeconds: LEDGER_REQUEST_TIMEOUT_SECONDS});
      }

      this.checkLedgerDataResponse(messageJson);

      let jsonState:any[] = messageJson.state;
      let jsonMarker:unknown = messageJson.marker;

      //Only an admin connection gets the full page size. On other connections the JSON pages are smaller than the binary pages.
      //Then the rest of the objects is requested until the JSON format is complete for this binary page
      while(jsonState.length < messageBinary.state.length && jsonMarker != null) {
        let ledger_data_command_json_rest:LedgerDataRequest = {
          command: "ledger_data",
          limit: messageBinary.state.length - jsonState.length,
          binary: false,
          ledger_index: messageBinary.ledger_index,
          marker: jsonMarker
        }

        let messageJsonRest:any = await this.getJsonClient().send(ledger_data_command_json_rest, {timeoutSeconds: LEDGER_REQUEST_TIMEOUT_SECONDS});

        this.checkLedgerDataResponse(messageJsonRest);

        if(messageJsonRest.ledger_index != messageBinary.ledger_index || messageJsonRest.state.length == 0)
          throw "binary and json objects not the same!";

        jsonState = jsonState.concat(messageJsonRest.state);
        jsonMarker = messageJsonRest.marker;
      }

      if(messageJson.ledger_index != messageBinary.ledger_index || messageBinary.state.length != jsonState.length || !this.isSameMarker(messageBinary.marker, jsonMarker)) {
        throw "binary and json objects not the same!"
      }

      for(let i = 0; i < messageBinary.state.length; i++) {
        if(messageBinary.state[i].index == jsonState[i].index) {
          messageBinary.state[i]['parsed'] = jsonState[i];
        } else {
          console.log("####### NOT SAME INDEX!!! ###########")
          console.log("BINARY: " + messageBinary.state[i].index);
          console.log("JSON  : "  + jsonState[i].index)

          throw "binary and json objects not the same!";
        }
      }

      return {
        ledger_index: messageBinary.ledger_index,
        marker: messageBinary.marker,
        binaryState: messageBinary.state,
        jsonState: jsonState
      };
    }

    private checkLedgerDataResponse(message:any): void {
      if(!message || !Array.isArray(message.state) || !message.ledger_index) {
        //no valid page (for example an error response from the node). This is NOT the end of the ledger!
        console.log("invalid ledger_data response:");
        console.log((JSON.stringify(message) || "").substring(0,1000));
        throw "invalid ledger_data response";
      }
    }

    private isSameMarker(marker1:unknown, marker2:unknown): boolean {
      if(marker1 == null || marker2 == null)
        return marker1 == null && marker2 == null;

      return marker1 == marker2 || JSON.stringify(marker1) === JSON.stringify(marker2);
    }

    /**
     * Loads the header of the scanned ledger (hash, close time, total_coins). null if the node does not send it.
     */
    private async loadLedgerInfo(ledgerIndex:number): Promise<any> {
      let ledgerCommand:LedgerRequest = {
        command: "ledger",
        ledger_index: ledgerIndex
      }

      console.log("LEDGER COMMAND:")
      console.log(JSON.stringify(ledgerCommand));

      let ledgerInfo:any = null;

      //try a few times. Only this small request is repeated, the scanned pages are not read again
      for(let attempt = 1; attempt <= 5 && !ledgerInfo; attempt++) {
        try {
          let ledgerResponse = await this.getBinaryClient().send(ledgerCommand, {timeoutSeconds: LEDGER_REQUEST_TIMEOUT_SECONDS});

          console.log("LEDGER INFO:");
          console.log(JSON.stringify(ledgerResponse));

          if(ledgerResponse && ledgerResponse.ledger && ledgerResponse.ledger_hash)
            ledgerInfo = ledgerResponse;
        } catch(err) {
          console.log(err);
        }

        if(!ledgerInfo)
          await new Promise(resolve => setTimeout(resolve, 2000));
      }

      return ledgerInfo;
    }

    public getLedgerIndex(): number {
        return this.ledger_index;
    }

    public setLedgerIndex(index:number): void {
        this.ledger_index = index;
    }

    public getLedgerHash(): string {
        return this.ledger_hash;
    }

    public setLedgerHash(hash:string): void {
        this.ledger_hash = hash;
    }

    public getLedgerCloseTime(): string {
        return this.ledger_date;
    }

    public setLedgerCloseTime(closeTime: string): void {
        this.ledger_date = closeTime;
    }

    public getLedgerCloseTimeMs(): number {
        return this.ledger_time_ms;
    }

    public setLedgerCloseTimeMs(closeTimeInMs: number): void {
        this.ledger_time_ms = closeTimeInMs;
    }
}
