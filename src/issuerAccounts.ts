import { AccountNames } from './accountNames';
import { IssuerData } from "./util/types"
import { Offer } from 'xrpl/dist/npm/models/ledger';
import { stageFile } from './util/fileStore';

require("log-timestamp");

export class IssuerAccounts {

    private static _instance: IssuerAccounts;
    
    private accountInfo:AccountNames;

    private issuers: Map<string, IssuerData> = new Map();

    //accounts with lsfAllowTrustLineLocking. Applied to the issuer entries when saving
    private escrowEnabledAccounts: Set<string> = new Set();

    private current_ledger_index: number;
    private current_ledger_date: string;
    private current_ledger_time_ms: number;
    private current_ledger_hash: string;

    private constructor() { }

    public static get Instance(): IssuerAccounts
    {
        // Do you need arguments? Make it a regular static method instead.
        return this._instance || (this._instance = new this());
    }

    public async init(): Promise<void> {
        this.accountInfo = AccountNames.Instance;

        await this.accountInfo.init();
    }

    public async resolveIssuerToken(ledgerState:any): Promise<void> {   

      //the offers of the page are counted after its trustlines (so the issuers keep their order in the saved file)
      let offers:Offer[] = [];

      for(let i = 0; i < ledgerState.length; i++) {
        let ledgerObject:any = ledgerState[i];
        let ledgerEntryType:string = ledgerObject.LedgerEntryType;

        if(ledgerEntryType === 'RippleState') {
          this.addTrustline(ledgerObject);
        } else if(ledgerEntryType === 'Offer') {
          offers.push(ledgerObject);
        } else if(ledgerEntryType === 'AccountRoot') {
          if(this.isAllowTrustLineLockingEnabled(ledgerObject.Flags)) {
            this.escrowEnabledAccounts.add(ledgerObject.Account);
          }
        }
      }

      for(let j = 0; j < offers.length; j++) {
        //check taker gets first
        let takerGets = offers[j].TakerGets
        if(typeof(takerGets) === 'object') {
          //we are an issued currency so add offer to the list
          let issuer:string = takerGets.issuer;
          let currency:string = takerGets.currency;

          this.increaseOfferCount(issuer+"_"+currency);
        }

        let takerPays = offers[j].TakerPays
        if(typeof(takerPays) === 'object') {
          //we are an issued currency so add offer to the list
          let issuer:string = takerPays.issuer;
          let currency:string = takerPays.currency;

          this.increaseOfferCount(issuer+"_"+currency);
        }
      }
    }

    private addTrustline(rippleState:any): void {
      let amount:number = Number.parseFloat(rippleState.Balance.value);
      let currency:string = rippleState.Balance.currency;
      let issuer:string = null;
      
      if(amount > 0) {
        issuer = rippleState.HighLimit.issuer;
      } else if(amount < 0) {
        issuer = rippleState.LowLimit.issuer
      } else {
        //balance is zero. check who has a limit set
        if(Number.parseFloat(rippleState.HighLimit.value) > 0 && Number.parseFloat(rippleState.LowLimit.value) == 0)
          issuer = rippleState.LowLimit.issuer;
        else if(Number.parseFloat(rippleState.LowLimit.value) > 0 && Number.parseFloat(rippleState.HighLimit.value) == 0)
          issuer = rippleState.HighLimit.issuer;
        else 
          issuer = null; //can not determine issuer!
      }

      if(issuer != null && issuer != 'rhrFfvzZAytd8UHPH87UHMgHQ18nnLbpgN' && issuer != "rG9Fo4mgx5DEZp7zKUEchs3R3jSMbx3NhR" && issuer != "rfpzfcK67GNnptw9Z8P7cjx5B7zhu1zv1e") {  //remove gatehub issuer for SGB on their request and LCC fake issuer and old, unsued XPmarket token

        amount = amount < 0 ? amount * -1 : amount;
        let issuerKey = issuer + "_" + currency;

        if(amount >= 0) {

          //console.log("issuer: " + issuer);
          //console.log("balance: " + amount);

          this.addIssuer(issuerKey, amount);
        }
      }
    }

    isAllowTrustLineLockingEnabled(flags:number) {
      return flags && (flags & 1073741824) == 1073741824;
    }
    
    private addIssuer(issuer:string, amount:number): void {
      let issuerData:IssuerData = this.issuers.get(issuer);

      if(issuerData) {

        if(issuerData.amount == 0 && amount > 0) {
          //initialize user name to have faster access later on
          this.resolveIssuerInfos(issuer);
        }

        issuerData.amount = issuerData.amount + amount;
        issuerData.trustlines++;

        if(amount > 0)
          issuerData.holders++;
      } else {
        // add issuer now but remove him later if the issued value is 0!
        this.addNewIssuer(issuer, amount, 1, 0, (amount > 0 ? 1 : 0), false);

        if(amount > 0) {
          //initialize user name to have faster access later on
          this.resolveIssuerInfos(issuer);
        }
      }
    }

    //the kyc status is resolved in the background. The scan does not wait for it
    private resolveIssuerInfos(issuer:string): void {
      this.accountInfo.resolveKycStatus(issuer.substring(0, issuer.indexOf("_")));
      //await this.accountInfo.initAccountName(issuer.substring(0, issuer.indexOf("_")));
    }
    
    private addNewIssuer(issuer:string, amount: number, trustlines: number, offers: number, holders:number, escrowEnabled: boolean): void {
          this.issuers.set(issuer, {amount: amount, trustlines: trustlines, offers: offers, holders: holders, escrowEnabled: escrowEnabled});
    }

    private increaseOfferCount(issuer: string) {
      let issuerData:IssuerData = this.issuers.get(issuer);

      if(issuerData) {
        issuerData.offers++;
      } else {
        this.addNewIssuer(issuer, 0, 0, 1, 0, false);
      }
    }
  

  public getIssuer():Map<string, IssuerData> {
    return this.issuers;
  }

  public clearIssuer() {
      this.issuers.clear();
      this.escrowEnabledAccounts.clear();
      this.accountInfo.resetResolveCounters();
  }

  public getCurrentLedgerIndex(): number {
      return this.current_ledger_index;
    }

    public setCurrentLedgerIndex(index:number): void {
        this.current_ledger_index = index;
    }

    public getCurrentLedgerHash(): string {
        return this.current_ledger_hash;
    }

    public setCurrentLedgerHash(hash:string): void {
        this.current_ledger_hash = hash;
    }

    public getCurrentLedgerCloseTime(): string {
        return this.current_ledger_date;
    }

    public setCurrentLedgerCloseTime(closeTime: string): void {
        this.current_ledger_date = closeTime;
    }

    public getCurrentLedgerCloseTimeMs(): number {
        return this.current_ledger_time_ms;
    }

    public setCurrentLedgerCloseTimeMs(closeTimeInMs: number): void {
        this.current_ledger_time_ms = closeTimeInMs;
    }

    public saveKycDataToFS(): Promise<void> {
      return this.accountInfo.saveKycDataToFS();
    }

    public waitForKycLookups(maxWaitMs:number): Promise<void> {
      return this.accountInfo.waitForKycLookups(maxWaitMs);
    }

    //an error is not caught here: the scan must not be published when one of its files can not be written
    public async saveIssuerDataToFS(): Promise<void> {
      if(this.issuers.size > 0) {
          let issuerData:any = {
            ledger_index: this.getCurrentLedgerIndex(),
            ledger_hash: this.getCurrentLedgerHash(),
            ledger_close: this.getCurrentLedgerCloseTime(),
            ledger_close_ms: this.getCurrentLedgerCloseTimeMs(),
            issuers: {}
          };

          this.issuers.forEach((value, key, map) => {
              if(value.amount > 0) {
                //key is "issuer_currency". The flag is set on the issuer account
                value.escrowEnabled = this.escrowEnabledAccounts.has(key.substring(0, key.indexOf("_")));
                issuerData["issuers"][key] = value;
              }
          });

          stageFile("issuerData", JSON.stringify(issuerData));

          console.log("saved " + this.issuers.size + " issuer data to file system");
      } else {
        console.log("issuer data is empty!");
      }
    }
}