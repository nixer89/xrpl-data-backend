import { LedgerEntry } from "xrpl/dist/npm/models/ledger"

export interface Currency {
    token: string,
    balance: number
}

export interface IssuerAccount {
    issuer: string,
    tokens: Currency[]
}

export interface IssuerData {
    amount: number,
    trustlines: number,
    offers: number,
    holders:number,
    escrowEnabled:boolean
}

export interface NFT {
    NFTokenID: string,
    TransferFee: number,
    Issuer: string,
    Owner: string,
    Taxon: number,
    Sequence: number,
    URI: string,
    Flags?: number
}

export interface NFTokenOffer {
    Amount: any,
    Flags: number,
    NFTokenID: string,
    Owner: string,
    OfferID: string,
    Destination: string,
    Expiration: number
}
 
export interface IssuerVerification {
    resolvedBy: string,
    account: string,
    verified: boolean,
    kyc?: boolean,
    created?: string,
    domain?: string,
    username?: string,
    twitter?: string
}

export interface AdaptedLedgerObject {
    data: string,
    index: string,
    parsed: LedgerEntry
}

//the fields of an AccountRoot which are still needed after the scan
export interface AccountSummary {
    Account: string,
    Balance: string,
    OwnerCount: number,
    Flags: number,
    RegularKey?: string
}

export interface SupplyInfoType {
    ledger: number,
    closeTimeHuman: string,
    accounts: number,
    xrpExisting: number,
    xrp: {
        xrpTotalSupply: number,
        xrpTotalBalance: number,
        xrpTotalReserved: number,
        xrpTotalTransientReserves: number
    },
    ledger_data: string
}

export interface IOU {
    issuer: string,
    currency: string,
    value: string
}

export interface AMMPool {
    Account: string,
    Asset: string | IOU,
    Asset2: string | IOU,
    TradingFee: number,
    Flags: number
}

export interface FrozenTrustline {
    issuer: string,
    currency: string,
    account: string,
    deep: boolean
}
