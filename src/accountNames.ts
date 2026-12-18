import * as config from './util/config'
import * as fetch from 'node-fetch';
import * as scheduler from 'node-schedule';
import * as fs from 'fs';
import { DATA_PATH } from './util/config';
import { stageFile } from './util/fileStore';

require("log-timestamp");

export class AccountNames {

    private static _instance: AccountNames;

    //private bithompUserNames:Map<string, IssuerVerification> = new Map();
    private kycMap:Map<string, boolean> = new Map();
    private kycDistributorMap:Map<string, string> = new Map();

    //accounts which wait for their kyc lookup. The lookups run in the background, one after the other.
    //So a slow or not working kyc API can not block the ledger scan.
    private kycQueue:string[] = [];
    private kycQueuedAccounts:Set<string> = new Set();
    private kycLookupsRunning:boolean = false;

    //account -> time (ms). The lookup of this account failed and is not tried again before this time
    private kycRetryNotBefore:Map<string, number> = new Map();
    //no lookups before this time (ms). Set when the kyc API does not work
    private kycPausedUntil:number = 0;
    private kycFailuresInARow:number = 0;

    //only resolve 5k accounts per scan
    static readonly MAX_KYC_LOOKUPS_PER_SCAN = 5000;
    //the kyc API is seen as "not working" after this number of failed lookups in a row...
    static readonly MAX_KYC_FAILURES_IN_A_ROW = 5;
    //...then no lookups are sent for this time
    static readonly KYC_PAUSE_MS = 15 * 60 * 1000;
    //a lookup which was rejected for a single account is not sent again for this time
    static readonly KYC_RETRY_REJECTED_AFTER_MS = 24 * 60 * 60 * 1000;

    public resolveKycCounter:number = 0;

    private constructor() {
        //init kyc distributor account
        
        //ChorusX
        this.kycDistributorMap.set("rKk7mu1dNB25fsPEJ4quoQd5B8QmaxewKi", "rhmaAYX86K1drGCxaenoYH2GSBTReja7XH");

        //PALEOCOIN
        this.kycDistributorMap.set("rPfuLd1XmVyxkggAiT9fpLQU81GLb6UDZg", "rMuhg6cHRnNr4g4LnHrXvTrra6D47EG5wp");

        //FSE
        this.kycDistributorMap.set("rs1MKY54miDtMFEGyNuPd3BLsXauFZUSrj", "rNP3mFp8QGe1yXYMdypU7B5rXM1HK9VbDK");

        //SSE
        this.kycDistributorMap.set("rMDQTunsjE32sAkBDbwixpWr8TJdN5YLxu", "rNP3mFp8QGe1yXYMdypU7B5rXM1HK9VbDK");

        //XUM coin
        this.kycDistributorMap.set("r465PJyGWUE8su1oVoatht6cXZJTg1jc2m", "rGiMPyitoCRm4JpRyaTCzysHrifRQUVFs3");

        //Calorie Token
        this.kycDistributorMap.set("rNqGa93B8ewQP9mUwpwqA19SApbf62U7PY", "rUWHYEdNVA7aMCqP5a4WLqtqPAAYd58K83");

        //Hadalite
        this.kycDistributorMap.set("rHiPGSMBbzDGpoTPmk2dXaTk12ZV1pLVCZ", "rwKgwydb7NRHNS8gVpG6QEP2tYqPhroYrK");
        
        //Hada
        this.kycDistributorMap.set("rsR5JSisuXsbipP6sGdKdz5agjxn8BhHUC", "rwKgwydb7NRHNS8gVpG6QEP2tYqPhroYrK");

        //SEC
        this.kycDistributorMap.set("rDN4Ux1WFJJsPCdqdfZgrDZ2icxdAmg2w", "rh3uXD4W3xb2EHCVkMHtNsRYuWgCexS5m8");

        //CCN
        this.kycDistributorMap.set("rG1bDjT25WyvPz757YC9NqdRKyz9ywF8e8", "rEzza37GjHsctYj8XgzRZaXfxt9tC53xST");

        //XPUNK
        this.kycDistributorMap.set("rHEL3bM4RFsvF8kbQj3cya8YiDvjoEmxLq", "rnakpaiPo3ELjETRZxGmyRjcfTgvkRbF4q");

        //SCS
        this.kycDistributorMap.set("rHYr9XNQJf1Kury1wGkht7Hrb9d43PqSMw", "r9h9mkbZWxbWStY2JSaTgyZXJ93ctSUzyB");

        //ZEN
        this.kycDistributorMap.set("rD2C8cVUEdu1o6hiaouxzMpZELRYnVZnh4", "rPgJHaF44SXda465SJV8qphsgZNZ8QVHvn");

        //Equilibrium
        this.kycDistributorMap.set("rpakCr61Q92abPXJnVboKENmpKssWyHpwu", "r4j8qfTo2pBV7YLJMn5Uyga13vYBvikEc6");

        //LOVE
        this.kycDistributorMap.set("rDpdyF9LtYpwRdHZs8sghaPscE8rH9sgfs", "raebqdbssZx9bJaLFo3FtBRYu6UGqSQQv9");

        //AFA
        this.kycDistributorMap.set("ratAFAXeeKaVuAxuWB9W1LuXD5m7Aqf2BH", "ratAFANfrYBBcJetey1ogtafrUfwjWsxi6");

        //DUCK
        this.kycDistributorMap.set("rT5pAVAokKezWrjqnMBF3G8ah4fxVWVVx", "rNyPe9WWBcYGAMwdm4PP1Dj4M1wcjX4EAP");

        //Daric Token
        this.kycDistributorMap.set("rK9AtihZZYWAwZQnJCYzZnyW833vbcPXPf", "r4saqLswxQJRqUw6829X35Qv62dQAJqS1h");

        //XRdoge
        this.kycDistributorMap.set("rLqUC2eCPohYvJCEBJ77eCCqVL2uEiczjA", "rJyeLbeNKrMB2ZVcvqLQLQtB2tsGSw3u1F");
    }

    public static get Instance(): AccountNames
    {
        // Do you need arguments? Make it a regular static method instead.
        return this._instance || (this._instance = new this());
    }

    public async init(): Promise<void> {
        scheduler.scheduleJob("reloadKYC", {dayOfWeek: 4, hour: 0, minute: 59, second: 0}, () => this.resetKyc());
        //await this.loadBithompUserNamesFromFS();
        await this.loadKycDataFromFS();
    }

    public async resetKyc() {
        try {
            //reset all no KYC accounts
            let iteratorMap2: Map<string, boolean> = new Map(this.kycMap);
            iteratorMap2.forEach((value, key, map) => {
                if(!value)
                    this.kycMap.delete(key);
            });
        } catch(err) {
            console.log(err);
            console.log("some weird error happened while resetting KYC!");
        }
    }

    /**
    private async loadBithompSingleAccountName(xrplAccount: string): Promise<void> {
        try {

            if(this.resolveBithompCounter > 5000) //only resolve 5k accounts at a time
                return;

            if(!this.bithompServiceNames.has(xrplAccount) && !this.xrpscanUserNames.has(xrplAccount) && !this.bithompUserNames.has(xrplAccount)) {
                //console.log("resolving: " + xrplAccount);
                this.resolveBithompCounter++;

                if(this.resolveBithompCounter%5000 ==0)
                    console.log("this.resolveBithompCounter: " + this.resolveBithompCounter);

                let bithompResponse:any = await fetch.default("https://bithomp.com/api/v2/address/"+xrplAccount+"?username=true&verifiedDomain=true", {headers: { "x-bithomp-token": config.BITHOMP_TOKEN }})
                
                //console.log("bithomp USER names status: " + bithompResponse.status);
                
                if(bithompResponse && bithompResponse.ok) {
                    let accountInfo:any = await bithompResponse.json();
            
                    console.log("resolved: " + JSON.stringify(accountInfo));
                    if(accountInfo) {
                        let username:string = accountInfo.username ? accountInfo.username : "";
                        let verifiedDomain:string = accountInfo.verifiedDomain;

                        this.bithompUserNames.set(xrplAccount, {resolvedBy: "Bithomp", account: xrplAccount, domain: verifiedDomain, verified: (verifiedDomain && verifiedDomain.trim().length > 0 ? true : false), username: username, twitter: null});
                    } else {
                        this.bithompUserNames.set(xrplAccount, null);
                    }

                    console.log("bithompUserNames size: " + this.bithompUserNames.size);
                }
            }
        } catch(err) {
            console.log("err retrieving single addresse from bithomp");
            console.log(err);
        }   
    }
     */

    /**
     * Queues the kyc lookup of the account (and of its distributor account) if the status is not known yet.
     * Returns immediately. The lookups run in the background.
     */
    public resolveKycStatus(xrplAccount: string): void {
        this.queueKycLookup(xrplAccount);

        //resolve distributor account status!
        let distributorAccount:string = this.kycDistributorMap.get(xrplAccount);

        if(distributorAccount != null)
            this.queueKycLookup(distributorAccount);
    }

    private queueKycLookup(xrplAccount: string): void {
        if(this.kycMap.has(xrplAccount) || this.kycQueuedAccounts.has(xrplAccount))
            return;

        if(this.resolveKycCounter >= AccountNames.MAX_KYC_LOOKUPS_PER_SCAN)
            return;

        let now = Date.now();

        if(now < this.kycPausedUntil)
            return;

        let retryNotBefore:number = this.kycRetryNotBefore.get(xrplAccount);

        if(retryNotBefore != null) {
            if(now < retryNotBefore)
                return;

            this.kycRetryNotBefore.delete(xrplAccount);
        }

        this.resolveKycCounter++;

        if(this.resolveKycCounter == AccountNames.MAX_KYC_LOOKUPS_PER_SCAN)
            console.log("this.resolveKycCounter: " + this.resolveKycCounter + ". No more kyc lookups for this scan.");

        this.kycQueuedAccounts.add(xrplAccount);
        this.kycQueue.push(xrplAccount);

        this.startKycLookups();
    }

    private startKycLookups(): void {
        if(this.kycLookupsRunning)
            return;

        this.kycLookupsRunning = true;

        this.runKycLookups().catch(err => {
            console.log("error while resolving kyc status");
            console.log(err);
        }).then(() => {
            this.kycLookupsRunning = false;

            //accounts which were added in the last moment
            if(this.kycQueue.length > 0)
                this.startKycLookups();
        });
    }

    private async runKycLookups(): Promise<void> {
        while(this.kycQueue.length > 0) {
            let xrplAccount:string = this.kycQueue.shift();

            try {
                await this.loadKycStatus(xrplAccount);
            } finally {
                this.kycQueuedAccounts.delete(xrplAccount);
            }
        }
    }

    private async loadKycStatus(xrplAccount: string): Promise<void> {
        //true: the kyc API itself has a problem (not reachable, too slow, overloaded). false: only this account was rejected
        let apiProblem:boolean = true;

        try {
            //console.log("RESOLVING KYC FOR: " + xrplAccount);
            let kycResponse:any = await fetch.default("https://xumm.app/api/v1/platform/kyc-status/" + xrplAccount + "?include_globalid=true", {signal: AbortSignal.timeout(config.HTTP_TIMEOUT_MS)})

            if(kycResponse && kycResponse.ok) {
                let kycInfo:any = await kycResponse.json();

                //console.log("resolved: " + JSON.stringify(kycInfo));
                if(kycInfo) {
                    this.kycMap.set(xrplAccount, kycInfo.kycApproved)
                } else {
                    this.kycMap.set(xrplAccount, null);
                }

                this.kycFailuresInARow = 0;

                //console.log("kycMap size: " + this.kycMap.size);
                return;
            }

            let status:number = kycResponse ? kycResponse.status : 0;
            console.log("kyc status for " + xrplAccount + " not resolved. http status: " + status);

            apiProblem = !(status >= 400 && status < 500 && status != 429);
        } catch(err) {
            console.log("err retrieving kyc status for " + xrplAccount);
            console.log(err);
        }

        if(!apiProblem) {
            //the API works, but it does not answer for this account. Do not ask again with every scan
            this.kycFailuresInARow = 0;
            this.kycRetryNotBefore.set(xrplAccount, Date.now() + AccountNames.KYC_RETRY_REJECTED_AFTER_MS);
            return;
        }

        this.kycFailuresInARow++;

        if(this.kycFailuresInARow >= AccountNames.MAX_KYC_FAILURES_IN_A_ROW) {
            //the API does not work right now. Stop here, the waiting accounts are queued again by one of the next scans
            console.log("kyc lookups failed " + this.kycFailuresInARow + " times in a row. No kyc lookups for the next " + (AccountNames.KYC_PAUSE_MS / 60000) + " minutes. " + this.kycQueue.length + " waiting lookups dropped.");

            this.kycFailuresInARow = 0;
            this.kycPausedUntil = Date.now() + AccountNames.KYC_PAUSE_MS;
            this.kycQueue = [];
            this.kycQueuedAccounts.clear();
        }
    }

    /**
     * Waits until all queued kyc lookups are done, but not longer than maxWaitMs
     */
    public async waitForKycLookups(maxWaitMs: number): Promise<void> {
        let waitUntil = Date.now() + maxWaitMs;

        while((this.kycLookupsRunning || this.kycQueue.length > 0) && Date.now() < waitUntil) {
            await new Promise(resolve => setTimeout(resolve, 100));
        }
    }

    /**
    async initAccountName(xrplAccount:string): Promise<void> {
        if(this.bithompServiceNames.has(xrplAccount)) {
            return;

        } else if(this.xrpscanUserNames.has(xrplAccount)) {
            return;
        
        } else if(this.bithompUserNames.has(xrplAccount)) {
            return;

        } else {
            //try to resolve user name - seems like it is a new one!
            return this.loadBithompSingleAccountName(xrplAccount);
        }
    }
    

    public async saveBithompUserNamesToFS(): Promise<void> {
        if(this.bithompUserNames && this.bithompUserNames.size > 0) {
            console.log("saving " + this.bithompUserNames.size + " bithomp user names!")
            let bithompNames:any = {};
            this.bithompUserNames.forEach((value, key, map) => {
                bithompNames[key] = value;
            });
            fs.writeFileSync(DATA_PATH+"bithompUserNames_new.js", JSON.stringify(bithompNames));
            fs.renameSync(DATA_PATH+"bithompUserNames_new.js", DATA_PATH+"bithompUserNames.js");

            //console.log("saved " + this.bithompUserNames.size + " user names to file system");
        }
    }

    private async loadBithompUserNamesFromFS(): Promise<void> {
        //console.log("loading bithomp user names from FS");
        try {
            if(fs.existsSync(DATA_PATH+"bithompUserNames.js")) {
                let bithompNames:any = JSON.parse(fs.readFileSync(DATA_PATH+"bithompUserNames.js").toString());
                //console.log(JSON.stringify(bithompNames));
                if(bithompNames) {
                    for (var account in bithompNames) {
                        if (bithompNames.hasOwnProperty(account)) {
                            this.bithompUserNames.set(account, bithompNames[account] != null ? bithompNames[account] : "");
                        }
                    }

                    console.log("loaded " + this.bithompUserNames.size + " user names from file system");
                }
            } else {
                console.log("bithomp user name file does not exist yet.")
            }
        } catch(err) {
            console.log("error reading bithomp user names from FS");
            console.log(err);
            this.bithompUserNames.clear();
        }
    }

     */

    //an error is not caught here: the scan must not be published when one of its files can not be written
    public async saveKycDataToFS(): Promise<void> {
        if(this.kycMap && this.kycMap.size > 0) {
            console.log("saving " + this.kycMap.size + " kycMap accounts!")
            let kycData:any = {};
            this.kycMap.forEach((value, key, map) => {
                kycData[key] = value;
            });

            stageFile("kycData", JSON.stringify(kycData));

            console.log("saved " + this.kycMap.size + " kyc data to file system");
        }
    }

    private async loadKycDataFromFS(): Promise<void> {
        //console.log("loading kyc data from FS");
        try {
            if(fs.existsSync(DATA_PATH+"kycData.js")) {
                let kycData:any = JSON.parse(fs.readFileSync(DATA_PATH+"kycData.js").toString());
                //console.log(JSON.stringify(bithompNames));
                if(kycData) {
                    for (var account in kycData) {
                        if (kycData.hasOwnProperty(account)) {
                            this.kycMap.set(account, kycData[account]);
                        }
                    }

                    console.log("loaded " + this.kycMap.size + " kyc data from file system");
                }
            } else {
                console.log("kyc data file does not exist yet.")
            }
        } catch(err) {
            console.log("error reading kyc data file from FS");
            console.log(err);
            this.kycMap.clear();
        }
    }

    public resetResolveCounters() {
        this.resolveKycCounter = 0;
    }
}