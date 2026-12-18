import * as fs from 'fs';
import { encodeAccountID } from 'ripple-address-codec';
import { NFT, NFTokenOffer } from './util/types';
import { DATA_PATH } from './util/config';
import { LargeMap } from './util/largeMap';
import { addStagedFile, removeWhenPublished, writeJsonArrayFiles } from './util/fileStore';

require("log-timestamp");

export class NftIssuerAccounts {

    private static _instance: NftIssuerAccounts;

    //save max 1 million NFTs / offers per file
    static readonly MAX_ENTRIES_PER_FILE = 1_000_000;
    //node.js can not handle a text above ~512 MB. A file with more characters could not be written or read as JSON
    static readonly MAX_CHARS_PER_FILE = 500_000_000;

    //a single Map can not hold more than ~16.7 million entries
    private nftokensMap: LargeMap<string, NFT> = new LargeMap();
    private nftOfferMap: LargeMap<string, NFTokenOffer> = new LargeMap();

    //issuer account id (hex) -> issuer address. Many NFTs have the same issuer
    private issuerAddressCache: Map<string, string> = new Map();

    //the pages of one owner follow each other in the ledger, so remember the last one
    private lastOwnerHex: string = null;
    private lastOwnerAddress: string = null;

    private current_ledger_index: number;
    private current_ledger_date: string;
    private current_ledger_time_ms: number;
    private current_ledger_hash: string;

    private constructor() { }

    public static get Instance(): NftIssuerAccounts
    {
        // Do you need arguments? Make it a regular static method instead.
        return this._instance || (this._instance = new this());
    }

    public async resolveNFToken(ledgerState:any): Promise<void> {

      for(let i = 0; i < ledgerState.length; i++) {
        let ledgerObject:any = ledgerState[i];

        if(ledgerObject.LedgerEntryType === 'NFTokenPage') {
          this.addNFTokenPage(ledgerObject);
        } else if(ledgerObject.LedgerEntryType === 'NFTokenOffer') {
          //add if not yet added
          this.nftOfferMap.set(ledgerObject.index, {
            Amount: ledgerObject.Amount ? ledgerObject.Amount : "0",
            Flags: ledgerObject.Flags ? ledgerObject.Flags : 0,
            NFTokenID: ledgerObject.NFTokenID,
            OfferID: ledgerObject.index,
            Owner: ledgerObject.Owner,
            Destination: ledgerObject.Destination ? ledgerObject.Destination : null,
            Expiration: ledgerObject.Expiration ? ledgerObject.Expiration : null
          });
        }
      }
    }

    private addNFTokenPage(nftokenPage:any): void {
      //the index of a NFTokenPage starts with the account id of the owner
      let ownerHex:string = nftokenPage.index.substring(0, 40);

      if(ownerHex !== this.lastOwnerHex) {
        this.lastOwnerAddress = encodeAccountID(Buffer.from(ownerHex, 'hex'));
        this.lastOwnerHex = ownerHex;
      }

      let nftOwner:string = this.lastOwnerAddress;
      let nftokens:any[] = nftokenPage.NFTokens

      if(nftokens && nftokens.length > 0) {
        for(let j = 0; j < nftokens.length; j++) {
          let singleNFTFromPage = nftokens[j]["NFToken"];

          if(singleNFTFromPage["NFTokenID"]) {
            this.addNFT(this.parseNFToken(singleNFTFromPage["NFTokenID"], nftOwner, singleNFTFromPage["URI"]));
          } else {
            console.log("NO TOKEN ID?????????????????????");
            console.log(JSON.stringify(singleNFTFromPage));
          }
        }
      }
    }

    /**
     * Reads the parts of a NFTokenID. Gives the same values as "parseNFTokenID" of xrpl.js, but much faster:
     *
     * 000B 0539 C35B55AA096BA6D87A6E6C965A6534150DC56E5E 12C5D09E 0000000C
     * +--- +--- +--------------------------------------- +------- +-------
     * |    |    |                                        |        `---> Sequence: NFTokenSequence of the issuer
     * |    |    |                                        `---> Taxon (scrambled)
     * |    |    `---> Issuer: account id
     * |    `---> TransferFee
     * `---> Flags
     */
    private parseNFToken(nftokenID:string, owner:string, uri:string): NFT {
      if(nftokenID.length !== 64)
        throw new Error("Attempting to parse a nftokenID with length " + nftokenID.length + ", but expected a token with length 64");

      let issuerHex = nftokenID.substring(8, 48);
      let issuer = this.issuerAddressCache.get(issuerHex);

      if(!issuer) {
        issuer = encodeAccountID(Buffer.from(issuerHex, 'hex'));
        this.issuerAddressCache.set(issuerHex, issuer);
      }

      let scrambledTaxon = parseInt(nftokenID.substring(48, 56), 16);
      let sequence = parseInt(nftokenID.substring(56, 64), 16);
      //the taxon is scrambled with (384160001 * sequence + 2459) modulo 2^32
      let scramble = (Math.imul(384160001, sequence) + 2459) >>> 0;

      return {
        NFTokenID: nftokenID,
        Issuer: issuer,
        Owner: owner,
        Taxon: (scrambledTaxon ^ scramble) >>> 0,
        TransferFee: parseInt(nftokenID.substring(4, 8), 16),
        Flags: parseInt(nftokenID.substring(0, 4), 16),
        Sequence: sequence,
        URI: uri
      };
    }

    public addNFT(newNft:NFT): void {
      if(newNft.Issuer !== "rQJgPT6xhpT5Jr6GhcQQSWH3qYq3dyFSqY") { //filter out spam NFT issuer
        this.nftokensMap.set(newNft.NFTokenID, newNft);
      }
    }

    public getNft(nftokenId:string) {
      return this.nftokensMap.get(nftokenId);
    }

    public getNFTMap():LargeMap<string, NFT> {
      return this.nftokensMap;
    }

    public getNFTOfferMap():LargeMap<string, NFTokenOffer> {
      return this.nftOfferMap;
    }

    public clearData() {
        this.nftokensMap.clear();
        this.nftOfferMap.clear();
        this.issuerAddressCache.clear();
        this.lastOwnerHex = null;
        this.lastOwnerAddress = null;
    }

    /**
     * Writes the new NFT files to "nfts/new". They replace the old files when all files of the scan are published.
     * An error is not caught here: the scan must not be published when one of its files can not be written.
     */
    public async saveNFTDataToFS(): Promise<void> {
      if(!fs.existsSync(DATA_PATH+"nfts"))
        fs.mkdirSync(DATA_PATH+"nfts");

      //delete old entries
      if(fs.existsSync(DATA_PATH+"nfts/new"))
        fs.rmSync(DATA_PATH+"nfts/new",{recursive: true, force: true});

      if(!fs.existsSync(DATA_PATH+"nfts/new"))
        fs.mkdirSync(DATA_PATH+"nfts/new");

      let currentWrittenLedger = this.readCurrentLedgerFromFS();

      if(this.getCurrentLedgerIndex() > currentWrittenLedger) {

        let ledgerInfo:any = {
          ledger_index: this.getCurrentLedgerIndex(),
          ledger_hash: this.getCurrentLedgerHash(),
          ledger_close: this.getCurrentLedgerCloseTime(),
          ledger_close_ms: this.getCurrentLedgerCloseTimeMs()
        };

        if(this.nftokensMap.size > 0) {
          console.time("saveNFTDataToFS");

          let numberOfFiles = this.writeFiles("nftData_", ledgerInfo, "nfts", this.nftokensMap.values());

          //delete left over files with a higher number from an older ledger
          this.removeStaleFilesWhenPublished("nftData_", numberOfFiles+1);

          console.timeEnd("saveNFTDataToFS");
        } else {
          console.log("nft data is empty!");
        }

        let numberOfOfferFiles = 0;

        if(this.nftOfferMap.size > 0) {
          console.time("saveNFTOffersToFS");

          numberOfOfferFiles = this.writeFiles("nftOffers_", ledgerInfo, "offers", this.nftOfferMap.values());

          console.timeEnd("saveNFTOffersToFS");
        } else {
          console.log("nft offer data is empty!");
        }

        //delete left over offer files with a higher number from an older ledger (all of them if there are no offers)
        this.removeStaleFilesWhenPublished("nftOffers_", numberOfOfferFiles+1);
      }

      //the temporary folder is empty when the files are published
      removeWhenPublished(DATA_PATH+"nfts/new");
    }

    private writeFiles(filePrefix:string, ledgerInfo:any, arrayName:string, entries:Iterable<any>): number {
      let numberOfFiles = writeJsonArrayFiles(fileNumber => DATA_PATH+"nfts/new/"+filePrefix+fileNumber+".js", ledgerInfo, arrayName, entries, NftIssuerAccounts.MAX_ENTRIES_PER_FILE, NftIssuerAccounts.MAX_CHARS_PER_FILE);

      for(let i = 1; i <= numberOfFiles; i++) {
        addStagedFile(DATA_PATH+"nfts/new/"+filePrefix+i+".js", DATA_PATH+"nfts/"+filePrefix+i+".js");
      }

      return numberOfFiles;
    }

    private removeStaleFilesWhenPublished(filePrefix:string, startNumber:number): void {
      for(let i = startNumber; i < startNumber+1000; i++) {
        if(fs.existsSync(DATA_PATH+"nfts/"+filePrefix+i+".js")) {
          removeWhenPublished(DATA_PATH+"nfts/"+filePrefix+i+".js");
        } else {
          break;
        }
      }
    }

    public readCurrentLedgerFromFS(): number {
      try {
        //console.log("loading nft issuer data from FS");
        if(fs.existsSync(DATA_PATH+"nfts/nftData_1.js")) {
            //the file has several hundred MB and starts with {"ledger_index":12345,... So only read the start of it
            let fileStart = Buffer.alloc(200);
            let fileDescriptor = fs.openSync(DATA_PATH+"nfts/nftData_1.js", 'r');
            let bytesRead = 0;

            try {
              bytesRead = fs.readSync(fileDescriptor, fileStart, 0, fileStart.length, 0);
            } finally {
              fs.closeSync(fileDescriptor);
            }

            let ledgerIndex = /^\s*\{\s*"ledger_index"\s*:\s*(\d+)/.exec(fileStart.toString('utf8', 0, bytesRead));

            if(ledgerIndex && Number(ledgerIndex[1])) {
                return Number(ledgerIndex[1]);
            } else {
              return -1;
            }
        } else {
          console.log("nft issuer data file does not exist yet.")
          return -1;
        }
      } catch(err) {
        console.log("error reading nft issuer data from FS");
        console.log(err);
        return -1;
      }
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
