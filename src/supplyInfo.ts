import { ENFORCE_TOTAL_COINS_CHECK } from './util/config';
import { AccountSummary, AdaptedLedgerObject, SupplyInfoType } from './util/types';
import { FeeSettings, SignerList } from 'xrpl/dist/npm/models/ledger';
import * as rippleAddressCodec from 'ripple-address-codec';
import { createHash } from 'crypto';
import { LedgerData } from './ledgerData';
import { LargeMap } from './util/largeMap';
import { stageFile } from './util/fileStore';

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

    //there are more accounts than a plain object (or a single Map) can hold.
    //Only the fields which are needed later are kept. The complete AccountRoot objects need more than twice the memory.
    accounts: LargeMap<string, AccountSummary> = new LargeMap();

    //account -> number of its offers and nft offers. Each of them is an owner reserve which the account gets back
    offersPerAccount: Map<string, number> = new Map();

    signer_lists: {
      [key: string]: SignerList
    } = {};

    //all XRP sums are counted in drops as BigInt. A normal number is only exact up to 2^53 drops (~9 billion XRP)
    xrpLockedInObjects:bigint = BigInt(0);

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
              this.accounts.set(entry.Account, {
                Account: entry.Account,
                Balance: entry.Balance,
                OwnerCount: entry.OwnerCount,
                Flags: entry.Flags,
                RegularKey: entry.RegularKey
              });
            }

            if(entry.LedgerEntryType === 'Offer') {
              this.offersPerAccount.set(entry.Account, (this.offersPerAccount.get(entry.Account) || 0) + 1);
            }

            if((entry as any).LedgerEntryType === 'NFTokenOffer') {
              //a NFTokenOffer has no "Account". The account which pays the reserve is the "Owner"
              let nftOfferOwner:string = (entry as any).Owner;
              this.offersPerAccount.set(nftOfferOwner, (this.offersPerAccount.get(nftOfferOwner) || 0) + 1);
            }

            if(entry.LedgerEntryType === 'SignerList') {
              this.signer_lists[entry.index] = entry;
            }

            if(entry.LedgerEntryType === 'Escrow') {
              //only add XRP escrows. Token escrows (IOU / MPT) have an object as Amount
              if(this.isDropsValue((entry as any).Amount)) {
                this.xrpLockedInObjects = this.xrpLockedInObjects + BigInt(entry.Amount);
              }
            }

            if(entry.LedgerEntryType === 'PayChannel') {
              //only count XRP paychannels
              if(this.isDropsValue((entry as any).Amount) && this.isDropsValue((entry as any).Balance)) {
                this.xrpLockedInObjects = this.xrpLockedInObjects + (BigInt(entry.Amount) - BigInt(entry.Balance));
              }
            }

            if(entry.LedgerEntryType === 'FeeSettings') {
              this.feeSetting = entry;
            }
        }
    }

    //XRP amounts are whole numbers of drops, given as text
    private isDropsValue(value:any): boolean {
      return typeof value === 'string' && /^-?[0-9]+$/.test(value);
    }

    //exact text of the XRP value, for example 1234567 drops -> "1.234567"
    private dropsToXrpText(drops:bigint): string {
      let negative = drops < BigInt(0);
      let absoluteDrops = negative ? -drops : drops;
      let xrp = (absoluteDrops / BigInt(1000000)).toString() + "." + (absoluteDrops % BigInt(1000000)).toString().padStart(6, "0");

      return negative ? "-" + xrp : xrp;
    }

    //the closest number to the exact XRP value
    private dropsToXrp(drops:bigint): number {
      return Number(this.dropsToXrpText(drops));
    }

    /**
     * Calculates the supply info out of the collected data and checks it.
     * Throws an error if the numbers are not consistent. Then nothing of this scan must be published.
     *
     * totalCoinsOfLedger: "total_coins" of the scanned ledger = all existing XRP in drops
     */
    public calculateSupply(totalCoinsOfLedger?:string): void {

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

      const ZERO = BigInt(0);

      let totalXrpInAccounts = ZERO;
      let circulatingXRP = ZERO;
      let numberOfAccounts = 0;
      let totalReservedXrp = ZERO;
      let totalTransientReserves = ZERO;

      for(let accRoot of this.accounts.values()) {
        let accountBalance = BigInt(accRoot.Balance);
        let spendableAccountBalance = this.isAccountBlackHoled(accRoot) ? ZERO : accountBalance;
        let reservedXrp = BigInt(accountReserve + ((accRoot.OwnerCount || 0) * ownerReserve));
        let transientReserve = BigInt((this.offersPerAccount.get(accRoot.Account) || 0) * ownerReserve);

        let xrpThatCanCirculate = spendableAccountBalance - reservedXrp + transientReserve;

        totalXrpInAccounts = totalXrpInAccounts + accountBalance;
        //add spendable xrp to total xrp count
        if(xrpThatCanCirculate > ZERO) {
          circulatingXRP = circulatingXRP + xrpThatCanCirculate;
        }

        totalReservedXrp = totalReservedXrp + reservedXrp;
        totalTransientReserves = totalTransientReserves + transientReserve;

        numberOfAccounts++;
      }

      let ledger_data:any = this.ledgerData.getLedgerData();

      if(ledger_data?.accountroot?.count != numberOfAccounts) {
        //something is wrong. Both numbers come from the same scan and have to match
        console.log("MISMATCH OF NUMBER OF ACCOUNTS:")
        console.log("ledger_data?.accountroot?.count: " + ledger_data?.accountroot?.count);
        console.log("numberOfAccounts: " + numberOfAccounts);

        throw new Error("supply info and ledger data do not have the same number of accounts");
      }

      let xrpInAccountsOfLedgerData:bigint = this.ledgerData.getExactTotal("accountroot", "BalanceValueTotal");

      if(xrpInAccountsOfLedgerData !== totalXrpInAccounts) {
        //something is wrong. Both numbers come from the same scan and have to match
        console.log("MISMATCH OF XRP IN XRPL ACCOUNTS:")
        console.log("ledger data BalanceValueTotal: " + xrpInAccountsOfLedgerData);
        console.log("totalXrpInAccounts: " + totalXrpInAccounts);

        throw new Error("supply info and ledger data do not have the same XRP in accounts");
      }

      let xrpExisting = totalXrpInAccounts + this.xrpLockedInObjects;

      //XRP only exists in accounts, escrows and payment channels. So the sum has to be the "total_coins" of the ledger
      if(totalCoinsOfLedger != null && this.isDropsValue(totalCoinsOfLedger)) {
        if(BigInt(totalCoinsOfLedger) === xrpExisting) {
          console.log("XRP found in the scan matches total_coins of the ledger: " + this.dropsToXrpText(xrpExisting) + " XRP");
        } else {
          console.log("MISMATCH OF EXISTING XRP:")
          console.log("total_coins of ledger " + this.getCurrentLedgerIndex() + " (drops): " + totalCoinsOfLedger);
          console.log("found in the scan (drops): " + xrpExisting + " (accounts: " + totalXrpInAccounts + ", escrows and payment channels: " + this.xrpLockedInObjects + ")");
          console.log("difference (drops): " + (xrpExisting - BigInt(totalCoinsOfLedger)));

          if(ENFORCE_TOTAL_COINS_CHECK)
            throw new Error("XRP found in the scan does not match total_coins of the ledger");
          else
            console.log("the scan is published anyway. Set ENFORCE_TOTAL_COINS_CHECK=true to not publish a scan with this difference.");
        }
      } else {
        console.log("total_coins of the ledger not known. Existing XRP not checked.");
      }

      this.supplyInfo = {
        ledger: this.getCurrentLedgerIndex(),
        closeTimeHuman: this.getCurrentLedgerCloseTime(),
        accounts: numberOfAccounts,
        xrpExisting: this.dropsToXrp(xrpExisting),
        xrp: {
          xrpTotalSupply: this.dropsToXrp(circulatingXRP),
          xrpTotalBalance: this.dropsToXrp(totalXrpInAccounts),
          xrpTotalReserved: this.dropsToXrp(totalReservedXrp),
          xrpTotalTransientReserves: this.dropsToXrp(totalTransientReserves)
        },
        ledger_data: JSON.stringify(ledger_data)
      }
    }

    public getSupplyInfo() {
      return this.supplyInfo;
    }

    public clearSupplyInfo() {
      this.supplyInfo = null;
      this.xrpLockedInObjects = BigInt(0);
      this.feeSetting = null;
      this.accounts = new LargeMap();
      this.offersPerAccount = new Map();
      this.signer_lists = {};
      
    }

    //an error is not caught here: the scan must not be published when one of its files can not be written
    public async saveSupplyInfoToFS(): Promise<void> {
      let supplyInfoToSave:string = JSON.stringify(this.supplyInfo);
      if(supplyInfoToSave && supplyInfoToSave.length > 0) {

          stageFile("supplyInfo", supplyInfoToSave);

          console.log("saved supply info to file system");
      } else {
        console.log("supply info is empty! Nothing saved");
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

  isAccountBlackHoled(accountRoot: AccountSummary): boolean {
    //known blackhole accounts
    if(this.blackholeAccounts.includes(accountRoot.Account)) {
      return true;
    }

    //a working master key or a usable regular key: not black holed. The signer list does not matter then.
    //(calculating the index of the signer list is expensive, so it is only done for the few accounts which need it)
    if(!this.isMasterKeyDisabled(accountRoot.Flags) || (accountRoot.RegularKey && !this.blackholeAccounts.includes(accountRoot.RegularKey))) {
      return false;
    }
    
    //has signer list but signer list is unable to sign!
    let noSignerListOrSignerListBlackholed = false;
    const signerList:SignerList = this.signer_lists[this.createSignerListHash(accountRoot.Account)];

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