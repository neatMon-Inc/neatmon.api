/*
    Description: Backup files uploaded by the AMN Connect app
    License: MIT
    Author: neatMon, Inc.

    A backup file (/backupN.json on the node) holds many node payloads:

      {
        "id": "21d23",          short device ID
        "hw": 204, "fw": 113,   latest known versions (informational)
        "ts": 1794418133,       reference time, epoch seconds
        "bkpCnt": 3,            number of entries
        "v": {
          "0":   { <payload> },
          "300": { <payload> }
        }
      }

    Each entry is one sync cycle's payload minus "id", "backup" and "bkpCnt".
    Its key is an offset in seconds from "ts" (it may be negative). Inside the
    entry each reading's "ts" is replaced by "o", its offset from "ts".
    Format of record: i52_firmware lib/neatMonBackup/BackupFormat.h
*/

const OFFSET_KEY = /^-?\d+$/;

function isPlainObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/*
** True when the body is a backup file. Live node payloads never carry a
** top-level "ts" (readings, "ctrl" and "cfg" hold their own).
*/
function isBackupFile(body) {
    return isPlainObject(body) && typeof body.ts === 'number';
}

/*
** Checks the structure of a backup file before it is queued.
** Returns null when it is valid, otherwise an error message.
*/
function checkBackupFile(body) {
    if (typeof body.id !== 'string' || body.id.length === 0)
        return 'Backup file: missing id';
    if (!Number.isInteger(body.ts))
        return 'Backup file: ts is not an integer';
    if (!isPlainObject(body.v))
        return 'Backup file: v is not an object';

    for (const key of Object.keys(body.v)) {
        if (!OFFSET_KEY.test(key))
            return 'Backup file: entry key "' + key + '" is not an integer';

        const entry = body.v[key];
        if (!isPlainObject(entry))
            return 'Backup file: entry "' + key + '" is not an object';
        if (entry.ctrl !== undefined && !Array.isArray(entry.ctrl))
            return 'Backup file: entry "' + key + '" has a ctrl that is not an array';
        if (entry.v === undefined)
            return 'Backup file: entry "' + key + '" has no v';
        if (!isPlainObject(entry.v))
            return 'Backup file: entry "' + key + '" has a v that is not an object';

        for (const sensor of Object.keys(entry.v)) {
            const readings = entry.v[sensor];
            if (!Array.isArray(readings))
                continue;
            for (const reading of readings) {
                if (isPlainObject(reading) && reading.o !== undefined && !Number.isInteger(reading.o))
                    return 'Backup file: entry "' + key + '", sensor "' + sensor + '" has a reading whose o is not an integer';
            }
        }
    }
    return null;
}

/*
** Copies an entry's "v", replacing each reading's "o" with "ts" (reference + o)
** in the same position. Readings without "o" and values that are not arrays
** are copied as they are, as the firmware's rebuild() does.
*/
function restoreReadings(v, ref) {
    const restored = {};
    for (const sensor of Object.keys(v)) {
        const readings = v[sensor];
        if (!Array.isArray(readings)) {
            restored[sensor] = readings;
            continue;
        }
        restored[sensor] = readings.map((reading) => {
            if (!isPlainObject(reading) || reading.o === undefined)
                return reading;
            const out = {};
            for (const field of Object.keys(reading)) {
                if (field === 'o')
                    out.ts = ref + reading.o;
                else
                    out[field] = reading[field];
            }
            return out;
        });
    }
    return restored;
}

/*
** Returns the node payloads held in a checked backup file, oldest offset first.
** Each one is the payload the node would have sent:
**   {"id": ..., <entry keys in order, readings' "o" back to "ts">, "backup": true}
*/
function unpackBackupFile(body) {
    const ref = body.ts;
    return Object.keys(body.v)
        .sort((a, b) => Number(a) - Number(b))
        .map((key) => {
            const entry = body.v[key];
            const payload = { id: body.id };
            for (const field of Object.keys(entry)) {
                if (field === 'v' && isPlainObject(entry.v))
                    payload.v = restoreReadings(entry.v, ref);
                else
                    payload[field] = entry[field];
            }
            payload.backup = true;
            return payload;
        });
}

module.exports = {
    isBackupFile,
    checkBackupFile,
    unpackBackupFile,
    restoreReadings
};
