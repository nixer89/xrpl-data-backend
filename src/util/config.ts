const RAW_DATA_PATH = process.env.DATA_PATH || '/home/api-data/';
//file names are appended directly to DATA_PATH, so make sure it ends with a separator
export const DATA_PATH = (RAW_DATA_PATH.endsWith('/') || RAW_DATA_PATH.endsWith('\\')) ? RAW_DATA_PATH : RAW_DATA_PATH + '/';

//the scan is scheduled at SCHEDULE_MINUTE+1, so only whole minutes from 0 to 58 can work
const RAW_SCHEDULE_MINUTE = process.env.SCHEDULE_MINUTE ? Number(process.env.SCHEDULE_MINUTE) : 0;
if(!Number.isInteger(RAW_SCHEDULE_MINUTE) || RAW_SCHEDULE_MINUTE < 0 || RAW_SCHEDULE_MINUTE > 58)
    throw new Error("SCHEDULE_MINUTE must be a whole number from 0 to 58");
export const SCHEDULE_MINUTE = RAW_SCHEDULE_MINUTE;

export const XRPL_NODE_URL = process.env.XRPL_NODE_URL || 'ws://127.0.0.1:6006';

//timeouts, so that a hanging request can not freeze the scan forever
const positiveNumberOrDefault = (value:string, defaultValue:number): number => {
    let parsed = Number(value);
    return value && Number.isFinite(parsed) && parsed > 0 ? parsed : defaultValue;
}
export const LEDGER_REQUEST_TIMEOUT_SECONDS = positiveNumberOrDefault(process.env.LEDGER_REQUEST_TIMEOUT_SECONDS, 300);
export const HTTP_TIMEOUT_MS = positiveNumberOrDefault(process.env.HTTP_TIMEOUT_MS, 30000);

//waiting time (seconds) before a failed ledger_data request is sent again. One value per retry: "5,15,60,180" are 4 retries
const retryDelaysOrDefault = (value:string, defaultValue:number[]): number[] => {
    if(!value)
        return defaultValue;

    let parsed = value.split(',').map(delay => Number(delay.trim()));

    if(parsed.some(delay => !Number.isFinite(delay) || delay < 0))
        throw new Error("LEDGER_RETRY_DELAYS_SECONDS must be a comma separated list of numbers, for example 5,15,60,180");

    return parsed;
}
export const LEDGER_RETRY_DELAYS_SECONDS = retryDelaysOrDefault(process.env.LEDGER_RETRY_DELAYS_SECONDS, [5, 15, 60, 180]);

//the XRP found in a scan is compared with "total_coins" of the scanned ledger. A difference is always written to the log.
//"true": a scan with a difference is not published (the files of the last scan stay)
export const ENFORCE_TOTAL_COINS_CHECK = process.env.ENFORCE_TOTAL_COINS_CHECK === 'true';
