import * as fs from 'fs';
import { DATA_PATH } from './config';

/**
 * All files of one scan are written under a temporary name first ("staged").
 * Only when every file was written without an error, the new files replace the old ones (publishStagedFiles).
 * So a reader of the files does not get a mix of two ledgers when something fails in between (for example a full disk).
 */

interface StagedFile {
    tempPath: string,
    finalPath: string
}

let stagedFiles: StagedFile[] = [];
let pathsToRemove: string[] = [];

//the text is collected up to this size before it is written to the file
const WRITE_BUFFER_CHARS = 8_000_000;

/**
 * Writes the content to DATA_PATH+fileName+"_new.js". publishStagedFiles() moves it to DATA_PATH+fileName+".js"
 */
export function stageFile(fileName:string, content:string): void {
    let tempPath = DATA_PATH+fileName+"_new.js";

    //register first, so a half written file is removed by discardStagedFiles()
    addStagedFile(tempPath, DATA_PATH+fileName+".js");
    fs.writeFileSync(tempPath, content);
}

/**
 * Same as stageFile for {...header, [arrayName]: [entries]}, but without building the complete JSON text in memory.
 */
export function stageJsonArrayFile(fileName:string, header:any, arrayName:string, entries:Iterable<any>): void {
    let tempPath = DATA_PATH+fileName+"_new.js";

    addStagedFile(tempPath, DATA_PATH+fileName+".js");
    writeJsonArrayFiles(() => tempPath, header, arrayName, entries, Infinity, Infinity, true);
}

/**
 * Registers a file which is already written to tempPath. publishStagedFiles() moves it to finalPath
 */
export function addStagedFile(tempPath:string, finalPath:string): void {
    stagedFiles.push({tempPath: tempPath, finalPath: finalPath});
}

/**
 * Registers an old file or folder which is deleted when the new files are published
 */
export function removeWhenPublished(path:string): void {
    pathsToRemove.push(path);
}

/**
 * Replaces the old files by the staged files (rename replaces a file in one step, a reader never sees a half written file)
 */
export function publishStagedFiles(): void {
    while(stagedFiles.length > 0) {
        fs.renameSync(stagedFiles[0].tempPath, stagedFiles[0].finalPath);
        stagedFiles.shift();
    }

    for(let i = 0; i < pathsToRemove.length; i++) {
        try {
            fs.rmSync(pathsToRemove[i], {recursive: true, force: true});
        } catch(err) {
            console.log("error deleting old file: " + pathsToRemove[i]);
            console.log(err);
        }
    }

    pathsToRemove = [];
}

/**
 * Deletes the staged files which are not published yet. The old files stay as they are.
 */
export function discardStagedFiles(): void {
    for(let i = 0; i < stagedFiles.length; i++) {
        try {
            fs.rmSync(stagedFiles[i].tempPath, {force: true});
        } catch(err) {
            console.log("error deleting temporary file: " + stagedFiles[i].tempPath);
            console.log(err);
        }
    }

    stagedFiles = [];
    pathsToRemove = [];
}

export function hasStagedFiles(): boolean {
    return stagedFiles.length > 0;
}

/**
 * Writes {...header, [arrayName]: [entries]} to one or more files. The entries are written one by one.
 *
 * node.js can not create a string above ~512 MB. JSON.stringify of a large list fails with "Invalid string length",
 * and a reader can not load a larger file with JSON.parse either. So a new file is started when a file
 * has maxEntriesPerFile entries or when it would get more than maxCharsPerFile characters.
 *
 * The content of a file is the same as from JSON.stringify.
 *
 * pathOfFile: returns the path for the file number (starting with 1)
 * writeEmptyFile: also write a file when there are no entries
 * returns the number of written files
 */
export function writeJsonArrayFiles(pathOfFile:(fileNumber:number) => string, header:any, arrayName:string, entries:Iterable<any>, maxEntriesPerFile:number, maxCharsPerFile:number, writeEmptyFile:boolean = false): number {
    //JSON.stringify gives {...,"arrayName":[]} -> the closing "]}" is cut off and the entries are added behind it
    let emptyFileText = JSON.stringify(Object.assign({}, header, {[arrayName]: []}));

    if(!emptyFileText.endsWith("[]}"))
        throw new Error("can not write json file: '" + arrayName + "' has to be the last property");

    let fileStart = emptyFileText.substring(0, emptyFileText.length-2);
    let fileEnd = "]}";

    let fileNumber = 0;
    let fileDescriptor:number = null;
    let entriesInFile = 0;
    let charsInFile = 0;
    let buffer:string[] = [];
    let charsInBuffer = 0;

    let writeBuffer = () => {
        if(buffer.length > 0) {
            let data = Buffer.from(buffer.join(""), 'utf8');
            let written = 0;

            //writeSync can write less than requested
            while(written < data.length) {
                written += fs.writeSync(fileDescriptor, data, written, data.length - written);
            }

            buffer = [];
            charsInBuffer = 0;
        }
    }

    let addText = (text:string) => {
        buffer.push(text);
        charsInBuffer += text.length;
        charsInFile += text.length;

        if(charsInBuffer >= WRITE_BUFFER_CHARS)
            writeBuffer();
    }

    let openNextFile = () => {
        fileNumber++;
        fileDescriptor = fs.openSync(pathOfFile(fileNumber), 'w');
        entriesInFile = 0;
        charsInFile = 0;
        addText(fileStart);
    }

    let closeFile = () => {
        addText(fileEnd);
        writeBuffer();
        fs.closeSync(fileDescriptor);
        fileDescriptor = null;
    }

    try {
        for(let entry of entries) {
            let entryText = JSON.stringify(entry);

            //same as JSON.stringify does it for a list entry without a value
            if(entryText === undefined)
                entryText = "null";

            if(fileDescriptor != null && (entriesInFile >= maxEntriesPerFile || (charsInFile + entryText.length + 1 + fileEnd.length) > maxCharsPerFile))
                closeFile();

            if(fileDescriptor == null)
                openNextFile();

            addText(entriesInFile > 0 ? ","+entryText : entryText);
            entriesInFile++;
        }

        if(fileDescriptor == null && fileNumber == 0 && writeEmptyFile)
            openNextFile();

        if(fileDescriptor != null)
            closeFile();
    } finally {
        //only still open when something failed
        if(fileDescriptor != null) {
            try {
                fs.closeSync(fileDescriptor);
            } catch(err) {
                console.log(err);
            }
        }
    }

    return fileNumber;
}
