import { AccountSummary, AdaptedLedgerObject, AMMPool, FrozenTrustline, IOU } from './util/types';
import { AccountRoot, AMM, RippleState } from 'xrpl/dist/npm/models/ledger';
import { LargeMap } from './util/largeMap';
import { stageFile, stageJsonArrayFile } from './util/fileStore';

require("log-timestamp");

//what is known about one LedgerEntryType. Looked up once per ledger object, so the names do not have to be built again and again
interface EntryTypeData {
    //LedgerEntryType in lower case = the key of this type in the ledger data
    name: string,
    //the entry of this type in the ledger data: count, size, property_count, special_data, flags, ...
    statistics: any,
    //the "property_count" entry of the statistics
    propertyCount: any,
    //property -> accounts which were already seen in this property
    uniqueAccounts: Map<string, LargeMap<string,number>>,
    //property of "special_data" -> exact sum in drops
    exactTotals: Map<string, bigint>,
    //properties of "special_data" which got a value that is not a whole number of drops. For them only the normal number is known
    inexactTotals: Set<string>,

    isAccountRoot: boolean,
    isRippleState: boolean,
    isOffer: boolean,
    isDirectoryNode: boolean,
    isNFTokenPage: boolean,
    isNFTokenOffer: boolean,
    isLedgerHashes: boolean,
    isSignerList: boolean,
    isEscrow: boolean,
    isAmm: boolean
}

export class LedgerData {

    private static _instance: LedgerData;

    private ledgerData: any = {};
    private escrows:any[] = [];
    private offers:any[] = [];
    private ammPools:AMMPool[] = [];

    private ammAccountRoots:Map<string, AccountRoot> = new Map();
    private ammTrustlines:Map<string, RippleState[]> = new Map();
    private ammAMMs:Map<string, AMM> = new Map();

    private transferRate:Map<string,number> = new Map();
    private tokenEscrowEnabled:string[] = [];
    private frozenAccounts:string[] = [];
    private frozenTrustlines:FrozenTrustline[] = [];

    //LedgerEntryType -> data of this type
    private entryTypes:Map<string, EntryTypeData> = new Map();
    private scannedObjects:number = 0;
    private objectsScanned:any = {};
    private objectsScannedAbove16:any = {};

    private current_ledger_index: number;
    private current_ledger_date: string;
    private current_ledger_time_ms: number;
    private current_ledger_hash: string;

    FLAG_65536:number = 65536;
    FLAG_131072:number = 131072;
    FLAG_262144:number = 262144;
    FLAG_524288:number = 524288;
    FLAG_1048576:number = 1048576;
    FLAG_2097152:number = 2097152;
    FLAG_4194304:number = 4194304;
    FLAG_8388608:number = 8388608;
    FLAG_16777216:number = 16777216;
    FLAG_67108864:number = 67108864;
    FLAG_134217728:number = 134217728;
    FLAG_268435456:number = 268435456;
    FLAG_536870912:number = 536870912;
    FLAG_1073741824:number = 1073741824;
    FLAG_2147483648:number = 2147483648;

    FLAG_SELL_NFT:number = 0x00000001;

    FLAG_AMM_NODE = 0x01000000;
    FLAG_LOW_DEEP_FREEZE = 0x02000000;
    FLAG_HIGH_DEEP_FREEZE = 0x04000000;

    //lsfLowFreeze, lsfHighFreeze, lsfLowDeepFreeze and lsfHighDeepFreeze
    FLAGS_ANY_FREEZE = 4194304 | 8388608 | 0x02000000 | 0x04000000;

    private constructor() { }

    public static get Instance(): LedgerData
    {
        // Do you need arguments? Make it a regular static method instead.
        return this._instance || (this._instance = new this());
    }

    public async resolveLedgerData(ledgerState:any): Promise<void> {

        for(let i = 0; i < ledgerState.length; i++) {
            let ledgerObject:AdaptedLedgerObject = ledgerState[i];
            let parsed:any = ledgerObject.parsed;
            let entryType:EntryTypeData = this.entryTypes.get(parsed.LedgerEntryType);

            if(!entryType) {
              entryType = this.createEntryType(parsed.LedgerEntryType);
            }

            //data is a hex string: 2 characters per byte
            entryType.statistics.size += ledgerObject.data.length / 2;
            entryType.statistics.count += 1;

            this.addAdditionalData(parsed, entryType);

            this.scannedObjects++;

            if(this.objectsScanned[parsed.LedgerEntryType]) {
              this.objectsScanned[parsed.LedgerEntryType] += 1;
            } else {
              this.objectsScanned[parsed.LedgerEntryType] = 1;
            }

            if(this.scannedObjects%1_000_000 == 0) {
              console.log("Scanned objects: " + this.scannedObjects);
              console.log(JSON.stringify(this.objectsScanned));
            }
        }

        //console.log("Total scanned objects: " + this.scannedObjects);
        //console.log(JSON.stringify(this.getLedgerData()));
    }

    private createEntryType(ledgerEntryType:string): EntryTypeData {
      let name = ledgerEntryType.toLowerCase();

      if(!this.ledgerData[name]) {
        this.ledgerData[name] = {
          count: 0,
          size: 0,
          percentage: 0
        };
      }

      let entryType:EntryTypeData = {
        name: name,
        statistics: this.ledgerData[name],
        propertyCount: null,
        uniqueAccounts: new Map(),
        exactTotals: new Map(),
        inexactTotals: new Set(),
        isAccountRoot: "accountroot" === name,
        isRippleState: "ripplestate" === name,
        isOffer: "offer" === name,
        isDirectoryNode: "directorynode" === name,
        isNFTokenPage: "nftokenpage" === name,
        isNFTokenOffer: "nftokenoffer" === name,
        isLedgerHashes: "ledgerhashes" === name,
        isSignerList: "signerlist" === name,
        isEscrow: "escrow" === name,
        isAmm: "amm" === name
      };

      this.entryTypes.set(ledgerEntryType, entryType);

      return entryType;
    }

    addAdditionalData(ledgerObject: any, entryType: EntryTypeData) {

      for (var property in ledgerObject) {
        if (ledgerObject.hasOwnProperty(property)) {
          this.addAdditionalProperty(ledgerObject, property, entryType);
        }
      }

      if(entryType.isNFTokenPage && !ledgerObject["NFTokens"]) {
        this.increaseCountForProperty(entryType, "nftoken_page_sizes","0", 1);
      }

      if(entryType.isDirectoryNode && !ledgerObject["Indexes"]) {

        if(ledgerObject["Owner"])
          this.increaseCountForProperty(entryType, "owner_page_sizes", "0", 1);
        else if (ledgerObject["NFTokenID"])
          this.increaseCountForProperty(entryType, "nft_offer_page_sizes", "0", 1);
        else
          this.increaseCountForProperty(entryType, "offer_page_sizes", "0", 1);
      }

      if(entryType.isLedgerHashes && !ledgerObject["Hashes"]) {
        this.increaseCountForProperty(entryType, "ledger_hashes_array_sizes", "0", 1);
      }

      if(entryType.isSignerList && !ledgerObject["SignerEntries"]) {
        this.increaseCountForProperty(entryType, "signer_list_sizes", "0", 1);
      }

      if(entryType.isEscrow) {
        this.escrows.push(ledgerObject)
      }

      if(entryType.isOffer) {
        this.offers.push(ledgerObject)
      }

      //amm logic
      if(entryType.isRippleState) {
        let trustline:RippleState = ledgerObject as RippleState;
        if(this.isAmmTrustline(trustline.Flags)) {
          const ammAccount = this.getAmmAccountFromTrustline(trustline);

          if(ammAccount) {
            if(this.ammTrustlines.has(ammAccount)) {
              this.ammTrustlines.get(ammAccount).push(trustline);
            } else {
              this.ammTrustlines.set(ammAccount, [trustline]);
            }
          }
        }

        //AMM trustlines can be frozen too, so check all trustlines
        this.collectFrozenTrustline(trustline);
      }

      if(entryType.isAccountRoot) {
        let accRoot:AccountRoot = ledgerObject as AccountRoot;

        if(accRoot.AMMID || this.ammAMMs.has(accRoot.Account)) {
          this.ammAccountRoots.set(accRoot.Account, accRoot);
        }

        if(accRoot.TransferRate && accRoot.TransferRate > 0) {
          this.transferRate.set(accRoot.Account, accRoot.TransferRate);
        }
      }

      if(entryType.isAmm) {
        let amm:AMM = ledgerObject as AMM;
        this.ammAMMs.set(amm.Account, amm);
      }
    }

    addAdditionalProperty(ledgerObject: any, property: string, entryType: EntryTypeData) {
      let value:any = ledgerObject[property];

      if(!value)
        return;

      //count the property
      if(!entryType.propertyCount) {
        if(!entryType.statistics["property_count"])
          entryType.statistics["property_count"] = {};

        entryType.propertyCount = entryType.statistics["property_count"];
      }

      if(entryType.propertyCount[property])
        entryType.propertyCount[property] += 1;
      else
        entryType.propertyCount[property] = 1;

      //special handling for some properties:
      switch(property) {
        case "Account":
        case "Destination":
        case "Owner":
        case "Authorize":
        case "NFTokenMinter":
        case "RegularKey": {
          if(value.length > 0) { //make sure property is set
            if(entryType.isAccountRoot && "Account" === property) {
              //every account has exactly one AccountRoot. No need to remember millions of accounts just to count them
              this.increaseCountForProperty(entryType, "special_data", "UniqueAccount", 1);
            } else if(this.isNewUniqueAccount(entryType, property, value)) {
              this.increaseCountForProperty(entryType, "special_data", "Unique"+property, 1);
            }
          }

          break;
        }

        case "HighLimit":
        case "LowLimit": {
          //the accounts of both properties are counted together
          if(this.isNewUniqueAccount(entryType, "accounts", value.issuer)) {
            this.increaseCountForProperty(entryType, "special_data", "UniqueAccount", 1);
          }

          break;
        }

        case "Balance": {
          if((value.value && value.value != "0") || (!value.value && value != "0")) {
            this.increaseCountForProperty(entryType, "special_data", "BalanceNotZero", 1);
          }

          if(!value.value && !value.issuer) {
            //count total amount of XRP
            this.addXrpTotal(entryType, "BalanceValueTotal", value);
          }

          break;
        }

        case "OwnerCount": {
          //count not owner count!
          this.increaseCountForProperty(entryType, "special_data", "OwnerCountTotal", value);
          break;
        }

        case "Amount": {
          if(!value.value && !value.issuer) {
            //count total amount of XRP
            this.addXrpTotal(entryType, "AmountValueTotal", value);
          }

          break;
        }

        case "SendMax": {
          if(!value.value && !value.issuer) {
            //count total amount of XRP
            this.addXrpTotal(entryType, "SendMaxValueTotal", value);
          }

          break;
        }

        case "TakerGets":
        case "TakerPays": {
          if(!value.value && !value.issuer) {
            //count total amount of XRP
            this.addXrpTotal(entryType, "XrpTotal", value);
          }

          break;
        }

        case "NFTokens": {
          //count not owner count!
          this.increaseCountForProperty(entryType, "special_data", "NftTotal", value.length);

          this.increaseCountForProperty(entryType, "nftoken_page_sizes", value.length+"", 1);
          break;
        }

        case "MintedNFTokens": {
          this.increaseCountForProperty(entryType, "special_data", "TotalMintedNFTs", Number(value));
          break;
        }

        case "BurnedNFTokens": {
          this.increaseCountForProperty(entryType, "special_data", "TotalBurnedNFTs", Number(value));
          break;
        }

        case "Indexes": {
          if(entryType.isDirectoryNode) {
            if(ledgerObject["Owner"]) {
              this.increaseCountForProperty(entryType, "owner_page_sizes", value.length+"", 1);
            } else if(ledgerObject["NFTokenID"]) {
              this.increaseCountForProperty(entryType, "nft_offer_page_sizes", value.length+"", 1);
            } else {
              this.increaseCountForProperty(entryType, "offer_page_sizes", value.length+"", 1);
            }
          } else {
            this.increaseCountForProperty(entryType, "page_sizes", value.length+"", 1);
          }

          break;
        }

        case "Hashes": {
          //count not owner count!
          this.increaseCountForProperty(entryType, "special_data", "LedgerHashesTotal", value.length);

          this.increaseCountForProperty(entryType, "ledger_hashes_array_sizes", value.length+"", 1);
          break;
        }

        case "SignerEntries": {
          //count not owner count!
          this.increaseCountForProperty(entryType, "special_data", "SignerListEntryTotals", value.length);

          this.increaseCountForProperty(entryType, "signer_list_sizes", value.length+"", 1);
          break;
        }

        case "Flags": {
          this.addFlags(ledgerObject, value, entryType);
          break;
        }
      }
    }

    addFlags(ledgerObject: any, flags: number, entryType: EntryTypeData) {
      if(entryType.isAccountRoot) {
        //Account Root Flags
        if(this.isDefaultRippleEnabled(flags))
          this.increaseCountForProperty(entryType, "flags", "lsfDefaultRipple", 1);

        if(this.isDepositAuthEnabled(flags))
          this.increaseCountForProperty(entryType, "flags", "lsfDepositAuth", 1);

        if(this.isMasterKeyDisabled(flags))
          this.increaseCountForProperty(entryType, "flags", "lsfDisableMaster", 1);

        if(this.isDisallowXRPEnabled(flags))
          this.increaseCountForProperty(entryType, "flags", "lsfDisallowXRP", 1);

        if(this.isGlobalFreezeEnabled(flags)) {
          this.increaseCountForProperty(entryType, "flags", "lsfGlobalFreeze", 1);
          this.frozenAccounts.push(ledgerObject.Account);
        }

        if(this.isNoFreezeEnabled(flags))
          this.increaseCountForProperty(entryType, "flags", "lsfNoFreeze", 1);

        if(this.isPasswordSpentEnabled(flags))
          this.increaseCountForProperty(entryType, "flags", "lsfPasswordSpent", 1);

        if(this.isRequireAuthEnabled(flags))
          this.increaseCountForProperty(entryType, "flags", "lsfRequireAuth", 1);

        if(this.isRequireDestinationTagEnabled(flags))
          this.increaseCountForProperty(entryType, "flags", "lsfRequireDestTag", 1);

        if(this.isAllowTrustLineClawbackEnabled(flags))
          this.increaseCountForProperty(entryType, "flags", "lsfAllowTrustLineClawback", 1);

        if(this.isAllowTrustLineLockingEnabled(flags)) {
          this.increaseCountForProperty(entryType, "flags", "lsfAllowTrustLineLocking", 1);
          this.tokenEscrowEnabled.push(ledgerObject.Account);
        }

        if(this.isDisallowIncomingCheckEnabled(flags))
          this.increaseCountForProperty(entryType, "flags", "lsfDisallowIncomingCheck", 1);

        if(this.isDisallowIncomingNFTokenOfferEnabled(flags))
          this.increaseCountForProperty(entryType, "flags", "lsfDisallowIncomingNFTokenOffer", 1);

        if(this.isDisallowIncomingPayChanEnabled(flags))
          this.increaseCountForProperty(entryType, "flags", "lsfDisallowIncomingPayChan", 1);

        if(this.isDisallowIncomingTrustlineEnabled(flags))
          this.increaseCountForProperty(entryType, "flags", "lsfDisallowIncomingTrustline", 1);
      }

      if(entryType.isOffer) {

        //Offer Flags
        if(this.isOfferFlagPassive(flags))
          this.increaseCountForProperty(entryType, "flags", "lsfPassive", 1);

        if(this.isOfferFlagSell(flags))
          this.increaseCountForProperty(entryType, "flags", "lsfSell", 1);
      }

      if(entryType.isSignerList) {

        //Signer List Flags
        if(this.isSignerListFlagOneOwnerCount(flags))
          this.increaseCountForProperty(entryType, "flags", "lsfOneOwnerCount", 1);
      }

      if(entryType.isRippleState) {

        if(this.isRippleStateFlagLowReserve(flags))
          this.increaseCountForProperty(entryType, "flags", "lsfLowReserve", 1);

        if(this.isRippleStateFlagHighReserve(flags))
          this.increaseCountForProperty(entryType, "flags", "lsfHighReserve", 1);

        if(this.isRippleStateFlagLowAuth(flags))
          this.increaseCountForProperty(entryType, "flags", "lsfLowAuth", 1);

        if(this.isRippleStateFlagHighAuth(flags))
          this.increaseCountForProperty(entryType, "flags", "lsfHighAuth", 1);

        if(this.isRippleStateFlagLowNoRipple(flags))
          this.increaseCountForProperty(entryType, "flags", "lsfLowNoRipple", 1);

        if(this.isRippleStateFlagHighNoRipple(flags))
          this.increaseCountForProperty(entryType, "flags", "lsfHighNoRipple", 1);

        if(this.isRippleStateFlagLowFreeze(flags))
          this.increaseCountForProperty(entryType, "flags", "lsfLowFreeze", 1);

        if(this.isRippleStateFlagHighFreeze(flags))
          this.increaseCountForProperty(entryType, "flags", "lsfHighFreeze", 1);

        if(this.isRippleStateFlagLowDeepFreeze(flags))
          this.increaseCountForProperty(entryType, "flags", "lsfLowDeepFreeze", 1);

        if(this.isRippleStateFlagHighDeepFreeze(flags))
          this.increaseCountForProperty(entryType, "flags", "lsfHighDeepFreeze", 1);
      }

      if(entryType.isNFTokenOffer) {

        if(this.isNFTokenOfferFlagSell(flags))
          this.increaseCountForProperty(entryType, "flags", "lsfSellNFToken", 1);
      }
    }

    //returns true if the account was not seen before in this group (a property, or "accounts" for both sides of a trustline)
    private isNewUniqueAccount(entryType: EntryTypeData, group: string, account: string): boolean {
      //one entry per account, so the maps can grow above the size limit of a single Map
      let knownAccounts:LargeMap<string,number> = entryType.uniqueAccounts.get(group);

      if(!knownAccounts) {
        knownAccounts = new LargeMap();
        entryType.uniqueAccounts.set(group, knownAccounts);
      }

      if(knownAccounts.has(account))
        return false;

      knownAccounts.set(account, 1);

      return true;
    }

    /**
     * Adds an XRP amount (in drops) to a sum of "special_data".
     * The sum of all balances is above 2^53 drops (~9 billion XRP). A normal number is not exact anymore above that,
     * so the amounts are also added as BigInt. The exact sum replaces the normal number at the end of the scan (applyExactTotals).
     */
    private addXrpTotal(entryType: EntryTypeData, property: string, value: any) {
      this.increaseCountForProperty(entryType, "special_data", property, Number(value));

      let isWholeNumber = typeof value === 'string' ? /^-?[0-9]+$/.test(value) : (typeof value === 'number' && Number.isSafeInteger(value));

      if(isWholeNumber) {
        let total:bigint = entryType.exactTotals.get(property);
        entryType.exactTotals.set(property, total === undefined ? BigInt(value) : total + BigInt(value));
      } else {
        //not a whole number of drops. This sum can not be counted exactly
        entryType.inexactTotals.add(property);
      }
    }

    /**
     * Writes the exact XRP sums into the ledger data. Has to be called once, after the last object was added.
     * (as a number in JSON, the exact sum is rounded to the closest possible value. The normal sum is off by much more)
     */
    public applyExactTotals(): void {
      this.entryTypes.forEach(entryType => {
        entryType.exactTotals.forEach((total, property) => {
          if(!entryType.inexactTotals.has(property) && entryType.statistics["special_data"]) {
            entryType.statistics["special_data"][property] = Number(total);
          }
        });
      });
    }

    /**
     * Exact value of an XRP sum of "special_data" in drops, for example ("accountroot", "BalanceValueTotal").
     * null if the sum can not be given exactly.
     */
    public getExactTotal(entryTypeName: string, property: string): bigint {
      let result:bigint = BigInt(0);

      for(let entryType of this.entryTypes.values()) {
        if(entryType.name === entryTypeName) {
          if(entryType.inexactTotals.has(property))
            return null;

          result = result + (entryType.exactTotals.get(property) || BigInt(0));
        }
      }

      return result;
    }

    increaseCountForProperty(entryType: EntryTypeData, storageType:string, property: string, increaseBy: number) {
      let storage:any = entryType.statistics[storageType];

      //create storage type if not set yet
      if(!storage) {
        storage = {};
        entryType.statistics[storageType] = storage;
      }

      //add property to storage and set a value
      if(storage[property])
        storage[property] = storage[property] + increaseBy;
      else
        storage[property] = increaseBy;
    }

    public getLedgerData() {
      return this.ledgerData;
    }

    public getEscrows() {
      return this.escrows;
    }

    public getOffers() {
      return this.offers;
    }

    public getAmmPools() {
      return this.ammPools;
    }

    public getLedgerDataV1(): any[] {
      let dataToUse = JSON.parse(JSON.stringify(this.ledgerData))
      let totalBytes:number = 0;
      for (let data in dataToUse) {
        if (dataToUse.hasOwnProperty(data)) {
            totalBytes += dataToUse[data].size;
        }
      }

      for (let data in dataToUse) {
        if (dataToUse.hasOwnProperty(data)) {
            dataToUse[data].percentage = Math.round(dataToUse[data].size * 100 / totalBytes*1000000)/1000000
        }
      }

      return [totalBytes, dataToUse];
    }

    public clearLedgerData() {
      this.ledgerData = {};
      this.escrows = [];
      this.offers = [];
      this.ammPools = [];
      this.ammAccountRoots = new Map();
      this.ammTrustlines = new Map();
      this.ammAMMs = new Map();
      this.transferRate = new Map();
      this.tokenEscrowEnabled = [];
      this.frozenAccounts = [];
      this.frozenTrustlines = [];
      this.entryTypes = new Map();
      this.scannedObjects = 0;
      this.objectsScanned = {};
      this.objectsScannedAbove16 = {};
    }

    /**
     * Writes all files of the ledger data under a temporary name. They replace the old files when all files of the scan are published.
     * An error is not caught here: the scan must not be published when one of its files can not be written.
     */
    public async saveLedgerDataToFS(): Promise<void> {
      if(this.ledgerData) {

        let ledger_data:any = {
          ledger_index: this.getCurrentLedgerIndex(),
          ledger_hash: this.getCurrentLedgerHash(),
          ledger_close: this.getCurrentLedgerCloseTime(),
          ledger_close_ms: this.getCurrentLedgerCloseTimeMs(),
          ledger_data: this.ledgerData
        };

        stageFile("ledgerData", JSON.stringify(ledger_data));

        console.log("saved ledger data to file system");
      } else {
        console.log("ledger data is empty! Nothing saved");
      }

      //escrows, offers and frozen trustlines are long lists. They are written entry by entry, because node.js can not create the complete text when it gets too large
      stageJsonArrayFile("escrows", {
        ledger_index: this.getCurrentLedgerIndex(),
        ledger_hash: this.getCurrentLedgerHash(),
        ledger_close: this.getCurrentLedgerCloseTime(),
        ledger_close_ms: this.getCurrentLedgerCloseTimeMs()
      }, "escrows", this.escrows);

      console.log("saved escrows to file system");

      if(this.offers && this.offers.length > 0) {

        stageJsonArrayFile("offers", {
          ledger_index: this.getCurrentLedgerIndex(),
          ledger_hash: this.getCurrentLedgerHash(),
          ledger_close: this.getCurrentLedgerCloseTime(),
          ledger_close_ms: this.getCurrentLedgerCloseTimeMs()
        }, "offers", this.offers);

        console.log(this.offers.length + " offers saved to file system");
      } else {
        console.log("offers empty! Nothing saved");
      }

      //collect AMM pool data and save to FS
      this.collectAmmPools();

      if(this.ammPools && this.ammPools.length > 0) {

        let amm_data:any = {
          ledger_index: this.getCurrentLedgerIndex(),
          ledger_hash: this.getCurrentLedgerHash(),
          ledger_close: this.getCurrentLedgerCloseTime(),
          ledger_close_ms: this.getCurrentLedgerCloseTimeMs(),
          amm_pools: this.ammPools
        };

        stageFile("amm_pools", JSON.stringify(amm_data));

        console.log(this.ammPools.length + " AMM pools saved to file system");
      } else {
        console.log("AMM pools empty! Nothing saved");
      }

      if(this.transferRate && this.transferRate.size > 0) {

        let rateArray:{account:string, rate:number}[] = [];

        for(let [account, rate] of this.transferRate) {
          rateArray.push({account: account, rate: rate});
        }

        let transfer_rate:any = {
          ledger_index: this.getCurrentLedgerIndex(),
          ledger_hash: this.getCurrentLedgerHash(),
          ledger_close: this.getCurrentLedgerCloseTime(),
          ledger_close_ms: this.getCurrentLedgerCloseTimeMs(),
          transfer_rate: rateArray
        };

        stageFile("transfer_rate", JSON.stringify(transfer_rate));

        console.log(rateArray.length + " transfer rates saved to file system");
      } else {
        console.log("transfer rates empty! Nothing saved");
      }

      if(this.tokenEscrowEnabled && this.tokenEscrowEnabled.length > 0) {

        let tokenEscrow:any = {
          ledger_index: this.getCurrentLedgerIndex(),
          ledger_hash: this.getCurrentLedgerHash(),
          ledger_close: this.getCurrentLedgerCloseTime(),
          ledger_close_ms: this.getCurrentLedgerCloseTimeMs(),
          token_escrow_enabled: this.tokenEscrowEnabled
        };

        stageFile("token_escrow", JSON.stringify(tokenEscrow));

        console.log(this.tokenEscrowEnabled.length + " token_escrow_enabled accounts saved to file system");
      } else {
        console.log("token escrow enabled empty! Nothing saved");
      }

      let frozenAccountsData:any = {
        ledger_index: this.getCurrentLedgerIndex(),
        ledger_hash: this.getCurrentLedgerHash(),
        ledger_close: this.getCurrentLedgerCloseTime(),
        ledger_close_ms: this.getCurrentLedgerCloseTimeMs(),
        frozen_accounts: this.frozenAccounts
      };

      stageFile("frozen_accounts", JSON.stringify(frozenAccountsData));

      console.log(this.frozenAccounts.length + " globally frozen accounts saved to file system");

      stageJsonArrayFile("frozen_trustlines", {
        ledger_index: this.getCurrentLedgerIndex(),
        ledger_hash: this.getCurrentLedgerHash(),
        ledger_close: this.getCurrentLedgerCloseTime(),
        ledger_close_ms: this.getCurrentLedgerCloseTimeMs()
      }, "frozen_trustlines", this.frozenTrustlines);

      console.log(this.frozenTrustlines.length + " frozen trustlines saved to file system");
    }

    private collectAmmPools(): void {
      this.ammPools = [];
      let ammAccounts = Array.from(this.ammAMMs.keys());
      let skippedMissingAccountRoot = 0;
      let skippedMissingTrustlines = 0;
      let skippedUnknownAsset = 0;

      for(let i = 0; i < ammAccounts.length; i++) {
        let ammAccount = ammAccounts[i];
        let ammObject:AMM = this.ammAMMs.get(ammAccount);
        let accRoot:AccountRoot|AccountSummary = this.getAccountRootForAmm(ammAccount);
        let trustlines:RippleState[] = this.ammTrustlines.get(ammAccount);

        let newAmmPool:AMMPool = {
          Account: ammAccount,
          Flags: ammObject.Flags,
          TradingFee: ammObject.TradingFee ?? 0,
          Asset: "",
          Asset2: ""
        };

        if(!accRoot || accRoot.Balance === undefined || accRoot.Balance === null) {
          skippedMissingAccountRoot++;
          continue;
        }

        //only XRP and issued currencies (trustlines) are known here. An asset without issuer is not automatically XRP!
        if(!this.isXrpOrIssuedCurrency(ammObject.Asset) || !this.isXrpOrIssuedCurrency(ammObject.Asset2)) {
          skippedUnknownAsset++;
          continue;
        }

        //determine assets
        if(!ammObject.Asset.issuer ) {
          //NO NEED TO DEDUCT RESERVES! an AMM pool can be drained completely
          newAmmPool.Asset = accRoot.Balance
        }

        if(!ammObject.Asset2.issuer ) {
          //NO NEED TO DEDUCT RESERVES! an AMM pool can be drained completely
          newAmmPool.Asset2 = accRoot.Balance;
        }

        //find trustline for asset
        if(trustlines) {
          for(let j = 0; j < trustlines.length; j++) {
            let trustline = trustlines[j];
            if(trustline && trustline.Balance) {
              let balanceValue = Number(trustline.Balance.value);

              let newAsset:IOU = {
                currency: trustline.Balance.currency,
                issuer: "",
                value: ""
              }

              //keep the exact value string from the ledger. A number can not hold all 16 digits
              if(balanceValue > 0) {
                  newAsset.issuer = trustline.HighLimit.issuer;
                  newAsset.value = trustline.Balance.value;
              } else if (balanceValue < 0) {
                newAsset.issuer = trustline.LowLimit.issuer;
                newAsset.value = trustline.Balance.value.startsWith("-") ? trustline.Balance.value.substring(1) : trustline.Balance.value;
              } else {
                //trustline has 0 balance
                newAsset.issuer = trustline.HighLimit.issuer === ammAccount ? trustline.LowLimit.issuer : trustline.HighLimit.issuer;
                newAsset.value = "0";
              }

              //add new asset to pool
              if(ammObject.Asset.currency === newAsset.currency && ammObject.Asset.issuer === newAsset.issuer) {
                newAmmPool.Asset = newAsset;
              } else if (ammObject.Asset2.currency === newAsset.currency && ammObject.Asset2.issuer === newAsset.issuer) {
                newAmmPool.Asset2 = newAsset;
              }
            }
          }
        } else {
          skippedMissingTrustlines++;
        }

        this.ammPools.push(newAmmPool);
      }

      if(skippedMissingAccountRoot > 0) {
        console.log(skippedMissingAccountRoot + " AMM pools skipped (account root not found)");
      }

      if(skippedUnknownAsset > 0) {
        console.log(skippedUnknownAsset + " AMM pools skipped (asset is not XRP and not an issued currency)");
      }

      if(skippedMissingTrustlines > 0) {
        console.log(skippedMissingTrustlines + " AMM pools missing trustline data");
      }
    }

    //XRP is {currency: "XRP"}, an issued currency is {currency: "...", issuer: "r..."}
    private isXrpOrIssuedCurrency(asset: any): asset is {currency: string, issuer?: string} {
      if(!asset || typeof asset.currency !== 'string')
        return false;

      return asset.issuer ? true : asset.currency === "XRP";
    }

  isAllowTrustLineClawbackEnabled(flags:number) {
    return this.isFlagSet(flags,this.FLAG_2147483648);
  }

  isAllowTrustLineLockingEnabled(flags:number) {
    return this.isFlagSet(flags,this.FLAG_1073741824);
  }

  isDisallowIncomingCheckEnabled(flags:number) {
    return this.isFlagSet(flags,this.FLAG_134217728);
  }

  isDisallowIncomingNFTokenOfferEnabled(flags:number) {
    return this.isFlagSet(flags,this.FLAG_67108864);
  }

  isDisallowIncomingPayChanEnabled(flags:number) {
    return this.isFlagSet(flags,this.FLAG_268435456);
  }
  
  isDisallowIncomingTrustlineEnabled(flags:number) {
    return this.isFlagSet(flags,this.FLAG_536870912);
  }
  
  isDefaultRippleEnabled(flags:number) {
    return this.isFlagSet(flags,this.FLAG_8388608);
  }

  isDepositAuthEnabled(flags:number) {
    return this.isFlagSet(flags,this.FLAG_16777216);
  }

  isMasterKeyDisabled(flags:number) {
    return this.isFlagSet(flags,this.FLAG_1048576);
  }

  isDisallowXRPEnabled(flags:number) {
    return this.isFlagSet(flags,this.FLAG_524288);
  }

  isGlobalFreezeEnabled(flags:number) {
    return this.isFlagSet(flags,this.FLAG_4194304);
  }

  isNoFreezeEnabled(flags:number) {
    return this.isFlagSet(flags,this.FLAG_2097152);
  }
  
  isPasswordSpentEnabled(flags:number) {
    return this.isFlagSet(flags,this.FLAG_65536);
  }

  isRequireAuthEnabled(flags:number) {
    return this.isFlagSet(flags,this.FLAG_262144);
  }

  isRequireDestinationTagEnabled(flags:number) {
    return this.isFlagSet(flags,this.FLAG_131072);
  }  

  isOfferFlagPassive(flags:number) {
    return this.isFlagSet(flags,this.FLAG_65536);
  }

  isOfferFlagSell(flags:number) {
    return this.isFlagSet(flags,this.FLAG_131072);
  }

  isSignerListFlagOneOwnerCount(flags:number) {
    return this.isFlagSet(flags,this.FLAG_65536);
  }

  isRippleStateFlagLowReserve(flags:number) {
    return this.isFlagSet(flags,this.FLAG_65536);
  }

  isRippleStateFlagHighReserve(flags:number) {
    return this.isFlagSet(flags,this.FLAG_131072);
  }

  isRippleStateFlagLowAuth(flags:number) {
    return this.isFlagSet(flags,this.FLAG_262144);
  }

  isRippleStateFlagHighAuth(flags:number) {
    return this.isFlagSet(flags,this.FLAG_524288);
  }

  isRippleStateFlagLowNoRipple(flags:number) {
    return this.isFlagSet(flags,this.FLAG_1048576);
  }

  isRippleStateFlagHighNoRipple(flags:number) {
    return this.isFlagSet(flags,this.FLAG_2097152);
  }

  isRippleStateFlagLowFreeze(flags:number) {
    return this.isFlagSet(flags,this.FLAG_4194304);
  }

  isRippleStateFlagHighFreeze(flags:number) {
    return this.isFlagSet(flags,this.FLAG_8388608);
  }

  isRippleStateFlagLowDeepFreeze(flags:number) {
    return this.isFlagSet(flags,this.FLAG_LOW_DEEP_FREEZE);
  }

  isRippleStateFlagHighDeepFreeze(flags:number) {
    return this.isFlagSet(flags,this.FLAG_HIGH_DEEP_FREEZE);
  }

  getAmmAccountFromTrustline(trustline: RippleState): string {
    const lowLimit = Number(trustline.LowLimit.value);
    const highLimit = Number(trustline.HighLimit.value);
    const trustlineBalance = Number(trustline.Balance.value);

    // AMM pseudo-account always has a 0 limit on its side of the trustline
    if(lowLimit === 0 && highLimit !== 0) {
      return trustline.LowLimit.issuer;
    }

    if(highLimit === 0 && lowLimit !== 0) {
      return trustline.HighLimit.issuer;
    }

    // Fallback when both limits are 0
    if(trustlineBalance > 0) {
      return trustline.LowLimit.issuer;
    }

    if(trustlineBalance < 0) {
      return trustline.HighLimit.issuer;
    }

    return "";
  }

  getAccountRootForAmm(ammAccount: string): AccountRoot|AccountSummary {
    let accRoot:AccountRoot|AccountSummary = this.ammAccountRoots.get(ammAccount);

    if(!accRoot) {
      const { SupplyInfo } = require('./supplyInfo');
      accRoot = SupplyInfo.Instance.accounts.get(ammAccount);
    }

    return accRoot;
  }

  collectFrozenTrustline(trustline: RippleState): void {
    //most trustlines have no freeze flag at all. Then there is nothing to resolve
    if(!trustline.Flags || (trustline.Flags & this.FLAGS_ANY_FREEZE) === 0) {
      return;
    }

    const { issuer, holder } = this.resolveIssuerAndHolder(trustline);
    if(!issuer || !holder || !this.isHolderTrustlineFrozen(trustline, holder)) {
      return;
    }

    this.frozenTrustlines.push({
      issuer,
      currency: trustline.Balance.currency,
      account: holder,
      deep: this.isHolderTrustlineDeepFrozen(trustline, holder)
    });
  }

  isHolderTrustlineDeepFrozen(trustline: RippleState, holder: string): boolean {
    const flags = trustline.Flags;
    const lowAccount = trustline.LowLimit.issuer;
    const highAccount = trustline.HighLimit.issuer;

    // Low deep-froze → high account is blocked
    if(holder === highAccount && this.isRippleStateFlagLowDeepFreeze(flags)) {
      return true;
    }

    // High deep-froze → low account is blocked
    if(holder === lowAccount && this.isRippleStateFlagHighDeepFreeze(flags)) {
      return true;
    }

    return false;
  }

  isHolderTrustlineFrozen(trustline: RippleState, holder: string): boolean {
    const flags = trustline.Flags;
    const lowAccount = trustline.LowLimit.issuer;
    const highAccount = trustline.HighLimit.issuer;

    // Low froze → high account is blocked
    if(holder === highAccount && (this.isRippleStateFlagLowFreeze(flags) || this.isRippleStateFlagLowDeepFreeze(flags))) {
      return true;
    }

    // High froze → low account is blocked
    if(holder === lowAccount && (this.isRippleStateFlagHighFreeze(flags) || this.isRippleStateFlagHighDeepFreeze(flags))) {
      return true;
    }

    return false;
  }

  resolveIssuerAndHolder(trustline: RippleState): { issuer: string, holder: string } {
    const balance = Number.parseFloat(trustline.Balance.value);
    let issuer: string = null;
    let holder: string = null;

    if(balance > 0) {
      issuer = trustline.HighLimit.issuer;
      holder = trustline.LowLimit.issuer;
    } else if(balance < 0) {
      issuer = trustline.LowLimit.issuer;
      holder = trustline.HighLimit.issuer;
    } else {
      if(Number.parseFloat(trustline.HighLimit.value) > 0 && Number.parseFloat(trustline.LowLimit.value) == 0) {
        issuer = trustline.LowLimit.issuer;
        holder = trustline.HighLimit.issuer;
      } else if(Number.parseFloat(trustline.LowLimit.value) > 0 && Number.parseFloat(trustline.HighLimit.value) == 0) {
        issuer = trustline.HighLimit.issuer;
        holder = trustline.LowLimit.issuer;
      }
    }

    return { issuer, holder };
  }

  isNFTokenOfferFlagSell(flags:number) {
    return this.isFlagSet(flags,this.FLAG_SELL_NFT);
  }

  isAmmTrustline(flags:number) {
    return this.isFlagSet(flags,this.FLAG_AMM_NODE);
  }

  isFlagSet(flags:number, flagToCheck:number)  {
    return flags && Math.abs((flags & flagToCheck)) == flagToCheck;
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
}