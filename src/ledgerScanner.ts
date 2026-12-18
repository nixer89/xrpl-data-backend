import * as scheduler from 'node-schedule';
import * as fetch from 'node-fetch';
import { IssuerAccounts } from './issuerAccounts';
import { LedgerData } from './ledgerData';
import { Client, LedgerDataRequest, LedgerRequest } from 'xrpl';
import { NftIssuerAccounts } from './nftIssuerAccounts';
import { SupplyInfo } from './supplyInfo';
import { SCHEDULE_MINUTE, XRPL_NODE_URL, LEDGER_REQUEST_TIMEOUT_SECONDS, HTTP_TIMEOUT_MS } from './util/config';
import { XrplClient } from 'xrpl-client';
import { unlinkSync, writeFileSync } from 'fs';
import { DATA_PATH } from './util/config';

require("log-timestamp");

export class LedgerScanner {

    private static _instance: LedgerScanner;

    private isRunning:boolean = false;
    private failedToScheduleCount: number = 0;

    //private xrplClient:XrplClient;

    private xrpljsClient:XrplClient;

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

        await this.readLedgerData(null, null, null, 0);

        //check if we can start right now
        let currentDate = new Date();
        currentDate.setSeconds(0);
        currentDate.setMilliseconds(0);

        let diff = currentDate.getMinutes() - SCHEDULE_MINUTE;

        if(diff >=1 && diff < 15) //only start if withing the first 15 minutes of schedule
          await this.readLedgerData(null, null, null, 0);

        scheduler.scheduleJob("readIssuedToken", {minute: (SCHEDULE_MINUTE+1)}, () => this.scheduleLoadingIssuerData());
        console.log("started ledger scan schedule. Waiting now.");
    }

    async scheduleLoadingIssuerData(): Promise<void> {
      //only let the tool run when it is currently NOT running or else weird stuff happens!
      if(!this.isRunning) {
        
        this.isRunning = true;
        this.failedToScheduleCount = 0;

        try {
          let success:boolean = await this.readLedgerData(null, null, null, 0);
          if(success) {
            console.log("loading ledger data successfull.")
            this.nftIssuerAccounts.clearData();
            this.issuerAccount.clearIssuer();
            this.ledgerData.clearLedgerData();
            this.supplyInfo.clearSupplyInfo();
          } else {
            console.log("loading ledger data not successfull.")
          }

          //start garbage collection!
          if (global.gc) {
            global.gc();
          } else {
              console.log('Garbage collection unavailable.  Pass --expose-gc when launching node to enable forced garbage collection.');
          }

          this.isRunning = false;
        } catch(err) {
          console.log(err);
          console.log("not cought error when running the scan. stopping.")
          this.isRunning = false;
        }
      } else {
        this.failedToScheduleCount++
        console.log("LEDGER SCAN ALREADY RUNNING!");

        if(this.failedToScheduleCount > 1) { //allow 2h of stuckness
          console.log("seems like the ledger scan is stuck. resetting and starting again.");
          process.exit(0);
        }
      }
    }

     public async readLedgerData(ledgerIndex:number, marker:unknown, oldMarker:unknown, retryCounter:number): Promise<boolean> {
        if(oldMarker && oldMarker == marker || (!marker && !oldMarker)) {
          console.log("increase retry counter");
          retryCounter++;

          if(retryCounter > 4) {
            console.log("giving up for this request.");
            return false;
          }
        } else if(marker != oldMarker) {
          //reset retry counter
          retryCounter = 0;
        }
        //console.log("new call: ledgerIndex: " + ledgerIndex);
        //console.log("new call: marker: " + marker);

        try {
          if(!ledgerIndex) { //no ledger index given. resolve latest ledger at exact matching time!
            let time = new Date();
            time.setMinutes(SCHEDULE_MINUTE);
            time.setSeconds(0);
            time.setMilliseconds(0);

            console.log("getting ledger index with:")
            console.log("https://xrpldata.inftf.org/v1/ledgers/ledger_index?date="+time.toISOString());

            let ledgerResponse = await fetch.default("https://xrpldata.inftf.org/v1/ledgers/ledger_index?date="+time.toISOString(), {timeout: HTTP_TIMEOUT_MS});

            if(ledgerResponse && ledgerResponse.ok) {
              let responseJson = await ledgerResponse.json();

              console.log("got response:")
              console.log(JSON.stringify(responseJson));

              if(responseJson && responseJson.ledger_index) {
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
          }
        } catch(err) {
          console.log("cannot read ledger index or ledger index too old. use 'validated'!");
          ledgerIndex = null;
        }

        if(!marker) {
            this.issuerAccount.clearIssuer();
            this.nftIssuerAccounts.clearData();
            this.ledgerData.clearLedgerData();
            this.supplyInfo.clearSupplyInfo();
            this.setLedgerCloseTime(null)
            this.setLedgerCloseTimeMs(null);
            this.setLedgerIndex(null);
            this.setLedgerHash(null);
        }
      
        //set to true as soon as the data of this page is added to the totals. From then on the page must not be processed again.
        let pageAggregationStarted:boolean = false;

        let ledger_data_command_binary:LedgerDataRequest = {
          command: "ledger_data",
          limit: 10000,
          binary: true
        }
    

        let ledger_data_command_json:LedgerDataRequest = {
          command: "ledger_data",
          limit: 10000,
          binary: false
        }
      
        if(ledgerIndex && typeof(ledgerIndex) === "number")
          ledger_data_command_binary.ledger_index = ledgerIndex;
        else
          ledger_data_command_binary.ledger_index = "validated";
      
        if(marker)
          ledger_data_command_binary.marker = ledger_data_command_json.marker = marker;
      
        try { 
          if(!this.xrpljsClient) {
              this.xrpljsClient = new XrplClient(XRPL_NODE_URL);

              //this.xrpljsClient = new Client("wss://xrplcluster.com");

              try {
                this.xrpljsClient.on('error', error => {
                  console.log(error);
                });
              } catch(err) {
                console.log(err);
              }
      
            try {
              console.log("connected: " + JSON.stringify(this.xrpljsClient.getState()));
              //console.log(JSON.stringify(this.xrplClient.getState()));
              //console.log(JSON.stringify(await this.xrplClient.send({command: "", "__api":"state"})));
            } catch(err) {
              return this.readLedgerData(ledgerIndex, marker, marker, retryCounter);
            }
          }

          
      
          //console.log("ws://127.0.0.1:6006");
          //console.log("calling with: " + JSON.stringify(ledger_data_command));
          //console.time("requesting binary");
          //console.log("requesting with: " + JSON.stringify(ledger_data_command_binary))
          let messageBinary = await this.xrpljsClient.send(ledger_data_command_binary, {timeoutSeconds: LEDGER_REQUEST_TIMEOUT_SECONDS});
          //console.log("length binary: " + messageBinary.state.length);
          //console.timeEnd("requesting binary");
                
          //console.log("got response: " + JSON.stringify(message).substring(0,1000));

          //console.log(JSON.stringify(await this.xrplClient.send({command: "", "__api":"state"})));
      
          if(messageBinary && Array.isArray(messageBinary.state) && messageBinary.ledger_index) {
            let newledgerIndex:number = messageBinary.ledger_index;
            //console.log("marker: " + messageBinary.marker);
            let newMarker:unknown = messageBinary.marker;

            //console.log("newMarker: " + newMarker);
            //console.log("ledger_index: " + newledgerIndex);

            ledger_data_command_json.ledger_index = newledgerIndex;          

            //console.time("requesting json");
            //console.log("requesting with: " + JSON.stringify(ledger_data_command_json))
            let messageJson = await this.xrpljsClient.send(ledger_data_command_json, {timeoutSeconds: LEDGER_REQUEST_TIMEOUT_SECONDS});
            //console.log("length json: " + messageJson.state.length);
            //console.timeEnd("requesting json");

            if(messageJson && Array.isArray(messageJson.state) && messageJson.ledger_index == messageBinary.ledger_index && messageBinary.state.length == messageJson.state.length && messageBinary.marker == messageJson.marker) {

              for(let i = 0; i < messageBinary.state.length; i++) {
                try {
                  if(messageBinary.state[i].index == messageJson.state[i].index)
                    messageBinary.state[i]['parsed'] = messageJson.state[i];
                  else {
                    console.log("####### NOT SAME INDEX!!! ###########")
                    console.log("BINARY: " + messageBinary.state[i].index);
                    console.log("JSON  : "  + messageJson.state[i].index)
                  }
                } catch(err) {
                  console.log(err);
                  console.log("binary: " + JSON.stringify(messageBinary.state[i]));
                  console.log("json: " + JSON.stringify(messageJson.state[i]));
                  return false;
                }
              }

              pageAggregationStarted = true;

              //console.time("resolveLedgerData binary");
              await this.ledgerData.resolveLedgerData(messageBinary.state);
              //console.timeEnd("resolveLedgerData binary");
              
              //console.time("resolveIssuerToken");
              await this.issuerAccount.resolveIssuerToken(messageJson.state);
              //console.timeEnd("resolveIssuerToken");

              await this.nftIssuerAccounts.resolveNFToken(messageJson.state);

              await this.supplyInfo.collectSupplyInfo(messageBinary.state);
            } else {
              throw "binary and json objects not the same!"
            }
            //console.log("done");
      
            //console.log("issuer size: " + this.issuerAccount.getIssuer().size);
            //console.log("nft size: " + this.nftIssuerAccounts.getNFTMap().size);

            if(newledgerIndex != null && newMarker != null) {
              return this.readLedgerData(newledgerIndex, newMarker, marker, retryCounter);
            } else {
              //only a valid page without a marker is the end of the ledger
              console.log("ALL DONE!");
              console.log("issuer size: " + this.issuerAccount.getIssuer().size);
              console.log("nft size: " + this.nftIssuerAccounts.getNFTMap().size);
              console.log("nft offer size: " + this.nftIssuerAccounts.getNFTOfferMap().size);

              //the "ledger" command and the files below must use the ledger that was really scanned
              ledgerIndex = newledgerIndex;
            }
          } else {
              //no valid page (for example an error response from the node). This is NOT the end of the ledger!
              console.log("invalid ledger_data response:");
              console.log(JSON.stringify(messageBinary).substring(0,1000));
              throw "invalid ledger_data response";
          }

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
              let ledgerResponse = await this.xrpljsClient.send(ledgerCommand, {timeoutSeconds: LEDGER_REQUEST_TIMEOUT_SECONDS});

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

          if(!ledgerInfo) {
            throw "invalid ledger response";
          }

          this.setLedgerIndex(ledgerIndex);
          this.setLedgerHash(ledgerInfo.ledger_hash);
          this.setLedgerCloseTime(ledgerInfo.ledger.close_time_human);
          this.setLedgerCloseTimeMs(ledgerInfo.ledger.close_time);

          writeFileSync(DATA_PATH+"processing", "true");

          //always save resolved user names to file system to make restart of server much faster
          //await this.issuerAccount.saveBithompNamesToFS();

          this.ledgerData.setCurrentLedgerIndex(ledgerIndex);
          this.ledgerData.setCurrentLedgerHash(ledgerInfo.ledger_hash);
          this.ledgerData.setCurrentLedgerCloseTime(ledgerInfo.ledger.close_time_human);
          this.ledgerData.setCurrentLedgerCloseTimeMs(ledgerInfo.ledger.close_time);

          await this.ledgerData.saveLedgerDataToFS();

          this.supplyInfo.setCurrentLedgerIndex(ledgerIndex);
          this.supplyInfo.setCurrentLedgerCloseTime(ledgerInfo.ledger.close_time_human);

          await this.supplyInfo.calculateSupplyAndSave();

          this.issuerAccount.setCurrentLedgerIndex(ledgerIndex);
          this.issuerAccount.setCurrentLedgerHash(ledgerInfo.ledger_hash);
          this.issuerAccount.setCurrentLedgerCloseTime(ledgerInfo.ledger.close_time_human);
          this.issuerAccount.setCurrentLedgerCloseTimeMs(ledgerInfo.ledger.close_time);
          
          await this.issuerAccount.saveKycDataToFS();
          await this.issuerAccount.saveIssuerDataToFS();

          this.nftIssuerAccounts.setCurrentLedgerIndex(ledgerIndex);
          this.nftIssuerAccounts.setCurrentLedgerHash(ledgerInfo.ledger_hash);
          this.nftIssuerAccounts.setCurrentLedgerCloseTime(ledgerInfo.ledger.close_time_human);
          this.nftIssuerAccounts.setCurrentLedgerCloseTimeMs(ledgerInfo.ledger.close_time);

          await this.nftIssuerAccounts.saveNFTDataToFS();

          /**
          //trigger online delete
          let canDeleteResponse = await this.xrpljsClient.request({
            command: 'can_delete',
            can_delete: 'now'
          });

          console.log(JSON.stringify(canDeleteResponse));
          **/

          //remove processing file to signal that files can be read again.
          await unlinkSync(DATA_PATH+"processing");
         
          return true;
      
        } catch(err) {
          console.log("err retrieving data. trying again with same marker.")
          console.log(err);

          if(pageAggregationStarted) {
            //the data of this page is already (partly) counted. Reading the page again would count it twice, so stop this scan without saving.
            console.log("error after the page was processed. stopping this scan. nothing was saved.");
            return false;
          }

          if(marker != null || (marker == null && ledgerIndex == null))
            return this.readLedgerData(ledgerIndex, marker, marker, retryCounter);
          else
            return false;
        }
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