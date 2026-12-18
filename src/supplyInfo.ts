import * as fs from 'fs';
import { DATA_PATH } from './util/config';
import { AdaptedLedgerObject, SupplyInfoType } from './util/types';
import { AccountRoot, FeeSettings, Offer, SignerList } from 'xrpl/dist/npm/models/ledger';
import * as rippleAddressCodec from 'ripple-address-codec';
import { createHash } from 'crypto';
import { LedgerData } from './ledgerData';
import { LargeMap } from './util/largeMap';

require("log-timestamp");

export class SupplyInfo {

    private static _instance: SupplyInfo;

    private ledgerData:LedgerData;
    private supplyInfo: SupplyInfoType;

    private current_ledger_index: number;
    private current_ledger_date: string;

    blackholeAccounts = [
      'rrrrrrrrrrrrrrrrrrrrrhoLvTp',        // Account Zero
      'rrrrrrrrrrrrrrrrrrrrBZbvji',         // Account One
      'rrrrrrrrrrrrrrrrrrrn5RM1rHd',        // NaN
    ]

    FLAG_65536:number = 65536;
    FLAG_131072:number = 131072;
    FLAG_262144:number = 262144;
    FLAG_524288:number = 524288;
    FLAG_1048576:number = 1048576;
    FLAG_2097152:number = 2097152;
    FLAG_4194304:number = 4194304;
    FLAG_8388608:number = 8388608;
    FLAG_16777216:number = 16777216;

    FLAG_SELL_NFT:number = 0x00000001;

    //there are more accounts than a plain object (or a single Map) can hold
    accounts: LargeMap<string, AccountRoot> = new LargeMap();

    offers: {
      [key: string]: Offer[]
    } = {};

    nft_offers: {
      [key: string]: any[]
    } = {};

    signer_lists: {
      [key: string]: SignerList
    } = {};

    xrpLockedInObjects:number = 0;

    feeSetting:FeeSettings = null;

    private constructor() { }

    public static get Instance(): SupplyInfo
    {
        // Do you need arguments? Make it a regular static method instead.
        return this._instance || (this._instance = new this());
    }

    public init() {
      this.ledgerData = LedgerData.Instance;
    }

    public async collectSupplyInfo(ledgerState:any): Promise<void> {

        for(let i = 0; i < ledgerState.length; i++) {
            let ledgerObject:AdaptedLedgerObject = ledgerState[i];

            let entry = ledgerObject.parsed;

            if(entry.LedgerEntryType === 'AccountRoot') {
              this.accounts.set(entry.Account, entry);
            }

            if(entry.LedgerEntryType === 'Offer') {
              if(!this.offers[entry.Account]) {
                this.offers[entry.Account] = [entry];
              } else {
                this.offers[entry.Account].push(entry);
              }
            }

            if((entry as any).LedgerEntryType === 'NFTokenOffer') {
              //a NFTokenOffer has no "Account". The account which pays the reserve is the "Owner"
              let nftOffer:any = entry;
              if(!this.nft_offers[nftOffer.Owner]) {
                this.nft_offers[nftOffer.Owner] = [entry];
              } else {
                this.nft_offers[nftOffer.Owner].push(entry);
              }
            }

            if(entry.LedgerEntryType === 'SignerList') {
              this.signer_lists[entry.index] = entry;
            }

            if(entry.LedgerEntryType === 'Escrow') {
              //only add XRP escrows. Token escrows (IOU / MPT) have an object as Amount
              if(typeof (entry as any).Amount === 'string' && !isNaN(Number(entry.Amount))) {
                this.xrpLockedInObjects = this.xrpLockedInObjects + Number(entry.Amount);
              }
            }

            if(entry.LedgerEntryType === 'PayChannel') {
              //only count XRP paychannels
              if(typeof (entry as any).Amount === 'string' && !isNaN(Number(entry.Amount)) && !isNaN(Number(entry.Balance))) {
                this.xrpLockedInObjects = this.xrpLockedInObjects + (Number(entry.Amount) - Number(entry.Balance));
              }
            }

            if(entry.LedgerEntryType === 'FeeSettings') {
              this.feeSetting = entry;
            }
        }
    }

    public async calculateSupplyAndSave(): Promise<void> {

      try {

        let accountReserve = 10000000;
        let ownerReserve = 2000000;

        if(this.feeSetting) {

          if('ReserveBase' in this.feeSetting) {
            accountReserve = this.feeSetting.ReserveBase;
            ownerReserve = this.feeSetting.ReserveIncrement;
          } else {
            accountReserve = Number(this.feeSetting.ReserveBaseDrops);
            ownerReserve = Number(this.feeSetting.ReserveIncrementDrops);
          }
        }

        let totalXrpInAccounts = 0;
        let circulatingXRP = 0;
        let numberOfAccounts = 0;
        let totalReservedXrp = 0;
        let totalTransientReserves = 0;
      

        for(let accRoot of this.accounts.values()) {
          let spendableAccountBalance = this.isAccountBlackHoled(accRoot) ? 0 : Number(accRoot.Balance);
          let reservedXrp = accountReserve + (accRoot.OwnerCount * ownerReserve);
          let transientReserve = ((this.offers[accRoot.Account] || []).length + (this.nft_offers[accRoot.Account] || []).length) * ownerReserve;

          let xrpThatCanCirculate = Math.max(spendableAccountBalance - reservedXrp + transientReserve, 0)

          totalXrpInAccounts = totalXrpInAccounts + Number(accRoot.Balance);
          //add spendable xrp to total xrp count
          if(xrpThatCanCirculate > 0) {
            circulatingXRP = circulatingXRP + xrpThatCanCirculate;
          }

          totalReservedXrp = totalReservedXrp + reservedXrp;
          totalTransientReserves = totalTransientReserves + transientReserve;

          numberOfAccounts++;
        }

        let ledger_data:any = this.ledgerData.getLedgerData();

        if(ledger_data?.accountroot?.count != numberOfAccounts) {
          //something is wrong. null ledger data coz it does not match!
          console.log("MISMATCH OF NUMBER OF ACCOUNTS:")
          console.log("ledger_data?.accountroot?.count: " + ledger_data?.accountroot?.count);
          console.log("numberOfAccounts: " + numberOfAccounts);

          ledger_data = null;
        }

        if(ledger_data?.accountroot?.special_data?.BalanceValueTotal != totalXrpInAccounts ) {
          //something is wrong. null ledger data coz it does not match!
          console.log("MISMATCH OF XRP IN XRPL ACCOUNTS:")
          console.log("ledger_data?.accountroot?.special_data?.BalanceValueTotal: " + ledger_data?.accountroot?.special_data?.BalanceValueTotal);
          console.log("totalXrpInAccounts: " + totalXrpInAccounts);

          ledger_data = null;
        }


        this.supplyInfo = {
          ledger: this.getCurrentLedgerIndex(),
          closeTimeHuman: this.getCurrentLedgerCloseTime(),
          accounts: numberOfAccounts,
          xrpExisting: (totalXrpInAccounts + this.xrpLockedInObjects)/1000000,
          xrp: {
            xrpTotalSupply: circulatingXRP/1000000,
            xrpTotalBalance: totalXrpInAccounts/1000000,
            xrpTotalReserved: totalReservedXrp/1000000,
            xrpTotalTransientReserves: totalTransientReserves/1000000
          },
          ledger_data: JSON.stringify(ledger_data)
        }

        await this.saveSupplyInfoToFS();
      } catch(err) {
        console.log(err);
      }
    }

    public getSupplyInfo() {
      return this.supplyInfo;
    }

    public clearSupplyInfo() {
      this.supplyInfo = null;
      this.xrpLockedInObjects = 0;
      this.feeSetting = null;
      this.accounts = new LargeMap();
      this.offers = {};
      this.nft_offers = {};
      this.signer_lists = {};
      
    }

    public async saveSupplyInfoToFS(): Promise<void> {
      try {
        let supplyInfoToSave:string = JSON.stringify(this.supplyInfo);
        if(supplyInfoToSave && supplyInfoToSave.length > 0) {

            //write to a temp file first, then rename. So a reader never sees a half written file
            fs.writeFileSync(DATA_PATH+"supplyInfo_new.js", supplyInfoToSave);
            fs.renameSync(DATA_PATH+"supplyInfo_new.js", DATA_PATH+"supplyInfo.js");

            console.log("saved supply info to file system");
        } else {
          console.log("supply info is empty! Nothing saved");
        }
      } catch(err) {
        console.log(err);
      }
    }

    public getCurrentLedgerIndex(): number {
      return this.current_ledger_index;
    }

    public setCurrentLedgerIndex(index:number): void {
        this.current_ledger_index = index;
    }

    public getCurrentLedgerCloseTime(): string {
        return this.current_ledger_date;
    }

    public setCurrentLedgerCloseTime(closeTime: string): void {
        this.current_ledger_date = closeTime;
    }

  isDefaultRippleEnabled(flags:number) {
      return flags && (flags & this.FLAG_8388608) == this.FLAG_8388608;
  }

  isDepositAuthEnabled(flags:number) {
    return flags && (flags & this.FLAG_16777216) == this.FLAG_16777216;
  }

  isMasterKeyDisabled(flags:number) {
    return flags && (flags & this.FLAG_1048576) == this.FLAG_1048576;
  }

  isDisallowXRPEnabled(flags:number) {
    return flags && (flags & this.FLAG_524288) == this.FLAG_524288;
  }

  isGlobalFreezeEnabled(flags:number) {
    return flags && (flags & this.FLAG_4194304) == this.FLAG_4194304;
  }

  isNoFreezeEnabled(flags:number) {
    return flags && (flags & this.FLAG_2097152) == this.FLAG_2097152;
  }
  
  isPasswordSpentEnabled(flags:number) {
    return flags && (flags & this.FLAG_65536) == this.FLAG_65536;
  }

  isRequireAuthEnabled(flags:number) {
    return flags && (flags & this.FLAG_262144) == this.FLAG_262144;
  }

  isRequireDestinationTagEnabled(flags:number) {
      return flags && (flags & this.FLAG_131072) == this.FLAG_131072;
  }  

  isOfferFlagPassive(flags:number) {
    return flags && (flags & this.FLAG_65536) == this.FLAG_65536;
  }

  isOfferFlagSell(flags:number) {
    return flags && (flags & this.FLAG_131072) == this.FLAG_131072;
  }

  isSignerListFlagOneOwnerCount(flags:number) {
    return flags && (flags & this.FLAG_65536) == this.FLAG_65536;
  }

  isRippleStateFlagLowReserve(flags:number) {
    return flags && (flags & this.FLAG_65536) == this.FLAG_65536;
  }

  isRippleStateFlagHighReserve(flags:number) {
    return flags && (flags & this.FLAG_131072) == this.FLAG_131072;
  }

  isRippleStateFlagLowAuth(flags:number) {
    return flags && (flags & this.FLAG_262144) == this.FLAG_262144;
  }

  isRippleStateFlagHighAuth(flags:number) {
    return flags && (flags & this.FLAG_524288) == this.FLAG_524288;
  }

  isRippleStateFlagLowNoRipple(flags:number) {
    return flags && (flags & this.FLAG_1048576) == this.FLAG_1048576;
  }

  isRippleStateFlagHighNoRipple(flags:number) {
    return flags && (flags & this.FLAG_2097152) == this.FLAG_2097152;
  }

  isRippleStateFlagLowFreeze(flags:number) {
    return flags && (flags & this.FLAG_4194304) == this.FLAG_4194304;
  }

  isRippleStateFlagHighFreeze(flags:number) {
    return flags && (flags & this.FLAG_8388608) == this.FLAG_8388608;
  }

  isNFTokenOfferFlagSell(flags:number) {
    return flags && (flags & this.FLAG_SELL_NFT) == this.FLAG_SELL_NFT;
  }

  isAccountBlackHoled(accountRoot: AccountRoot): boolean {
    let signerListHash = this.createSignerListHash(accountRoot.Account);

    //known blackhole accounts
    if(this.blackholeAccounts.includes(accountRoot.Account)) {
      return true;
    }
    
    //has signer list but signer list is unable to sign!
    let noSignerListOrSignerListBlackholed = false;
    const signerList:SignerList = this.signer_lists[signerListHash];

    if(!signerList || !signerList.SignerEntries) {
      noSignerListOrSignerListBlackholed = true;
    } else {
      //check if the signers which are NOT blackholed accounts can still reach the quorum
      let usableWeight = 0;

      for(let i = 0; i < signerList.SignerEntries.length; i++) {
        const signerEntry = signerList.SignerEntries[i].SignerEntry;

        if(!this.blackholeAccounts.includes(signerEntry.Account)) {
          usableWeight = usableWeight + Number(signerEntry.SignerWeight);
        }
      }

      noSignerListOrSignerListBlackholed = usableWeight < signerList.SignerQuorum;
    }

    //if master key disabled, no regular key set (or set to blackholed account) and no usable signer list -> black holed
    if(this.isMasterKeyDisabled(accountRoot.Flags) && (!accountRoot.RegularKey || this.blackholeAccounts.includes(accountRoot.RegularKey)) && noSignerListOrSignerListBlackholed) {
      return true;
    }

    //it has one signing option then it is not blackholed!
    return false;
  }

  createSignerListHash(address:string): string {
    let spaceKeyHex = "0053";
    let accountHex = Buffer.from(rippleAddressCodec.decodeAccountID(address)).toString('hex')
    let sequenceHex = "00000000";

    let hash = createHash('sha512').update(Buffer.from(spaceKeyHex+accountHex+sequenceHex, 'hex')).digest('hex').toUpperCase().slice(0, 64);

    return hash;
  }
}