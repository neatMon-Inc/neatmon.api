require('dotenv').config({});
const bull = require('bull');
const { json } = require('express');
const axios = require('axios');
const ObjectId = require('bson').ObjectId
const math = require('mathjs');
const MongoClient = require("mongodb").MongoClient;
const {
    deviceTimestampToDate,
    compareDeviceTimestamps,
    isCalibrationTimestampInRange,
    isBackupPayload,
    dedupeMeasurements,
    insertMeasurementBatch,
} = require("./measurementTime");
const {
    isDataSpikeFilterEnabled,
    isValidCalibratedNumber,
    createDataSpikeFilterState,
    selectForwardingValue,
} = require("./dataSpikeFilter");
const {
    ensureSpikeFilterStateIndexes,
    loadSpikeFilterState,
    saveSpikeFilterState,
    resetSpikeFilterState,
} = require("./spikeFilterState");
const FROM_NEATMON_IO = process.env.FROM_NEATMON_IO
const CONNECTION_URL = process.env.MONGO_URL;
const DATABASE_NAME = process.env.MONGO_DATABASE_NAME;
const DATABASE_COLLECTION = process.env.MONGO_DATABASE_COLLECTION_DATA;
const DATABASE_CONFIG = process.env.MONGO_DATABASE_COLLECTION_CONFIGURATION;
const MONGO_DATABASE_EDITOR_USER = process.env.MONGO_DATABASE_EDITOR_USER;
const MONGO_DATABASE_EDITOR_PASSWORD = process.env.MONGO_DATABASE_EDITOR_PASSWORD;
const REDIS_USERNAME = process.env.REDIS_USERNAME;
const REDIS_PASSWORD = process.env.REDIS_PASSWORD;
const REDIS_HOST = process.env.REDIS_HOST;
const REDIS_PORT = process.env.REDIS_PORT;
const REDIS_DB = process.env.REDIS_DB || 0;
let database, collection, mongoClient;

const REDIS_TLS = process.env.REDIS_TLS !== 'false';

const queue = new bull('data-queue', {
  redis: {
    host: REDIS_HOST,
    port: REDIS_PORT,
    db: REDIS_DB,
    username: REDIS_USERNAME,
    password: REDIS_PASSWORD,
    tls: REDIS_TLS ? {} : undefined
  }
});

queue.on('ready', () => {
  console.log(`Worker connected to Redis at ${REDIS_HOST}:${REDIS_PORT}, DB ${REDIS_DB}`);
});

queue.on('error', (err) => {
  console.error(`Redis connection error: ${err.message}`);
});

queue.on('stalled', (job) => {
  console.warn(`Job ${job.id} stalled, retrying...`);
});

queue.once('error', (err) => {
  console.error('Worker could not connect to Redis. Exiting process.');
  console.error(err);
  process.exit(1);
});

console.log('🚀 Worker queue initialized, waiting for jobs...');


async function connectToDatabase() {
    console.log("Connecting to database");
    try {
        const client = await MongoClient.connect(CONNECTION_URL, { useNewUrlParser: true })
        mongoClient = client
        database = client.db(DATABASE_NAME);
        console.log(DATABASE_COLLECTION);
        collection = database.collection(DATABASE_COLLECTION); // data storage

        unit_configuration = database.collection(DATABASE_CONFIG); // password storage
        await ensureSpikeFilterStateIndexes(database)
        console.log("Connected to `" + DATABASE_NAME + ":" + DATABASE_CONFIG + ", " + DATABASE_COLLECTION + "`!");
    }
    catch (e) {
        throw e
    }
}

queue.process(async (job) => {
    if (!database || !collection) {
        console.log('Database: Re-establishing connection...')
        await connectToDatabase();
    }
    else console.log("Database: Re-using connection....")

    const metadataSet = new Set()
    try {
        console.log("Worker Started Job")
        console.log(job.data)

        job.data.guid = sanitizeGuid(job.data.guid); // Sanitize incoming GUID
        
        const timestamps = []
        let docArray = [];
        let locationUpdate = ''
        let fw = job.data.fw
        let hw = job.data.hw
        let pn = job.data.pn
        let body = job.data.body
        let length = job.data.length
        let now = job.data.now

        if (now != null && length != null) {
            const date = new Date(now)
            const id = new ObjectId()
            docArray.push({
                metadata: {
                    id: id,
                    guid: job.data.guid,
                    sensor: 'sys',
                    type: 'bytes',
                },
                timestamp: date,
                data: parseInt(length),
            })
            metadataSet.add(JSON.stringify({
                guid: job.data.guid,
                sensor: 'sys',
                node: 'bytes',
                nodeType: 'singular',
                alias: [''],
            }))
        }
        else console.log("Data appears to be zero length..")

        const isBackup = isBackupPayload(job.data)
        if (isBackup) 
        {
            console.log("Backup data received!  Enqueing smart formula reset")
            await database.collection('formulas').updateMany(
                {
                    guid: job.data.guid,
                    type: { $ne: "calibration" }, // Don't apply to calibration formulas
                },
                {
                    $set: { recalcRequested: true }
                }
            );
        }

        // console.log(job.data)
        Object.keys(job.data.v).forEach((sensor) => {
            if (sensor === 'sys') {
                job.data.v[sensor].forEach((entry) => {
                    const measuredAt = deviceTimestampToDate(entry.ts)
                    timestamps.push(measuredAt)
                    if (entry.rs != null && measuredAt) { // Signal strength
                        const id = new ObjectId()
                        docArray.push({
                            metadata: {
                                id: id,
                                guid: job.data.guid,
                                sensor: sensor,
                                type: 'rssi',
                            },
                            timestamp: measuredAt,
                            data: entry.rs,
                        })
                        metadataSet.add(JSON.stringify({
                            guid: job.data.guid,
                            sensor: sensor,
                            node: 'rssi',
                            nodeType: 'singular',
                            alias: [''],
                        }))
                    }
                    if (entry.sq != null && measuredAt) { // Signal quality
                        const id = new ObjectId()
                        docArray.push({
                            metadata: {
                                id: id,
                                guid: job.data.guid,
                                sensor: sensor,
                                type: 'rsrq',
                            },
                            timestamp: measuredAt,
                            data: entry.sq,
                        })
                        metadataSet.add(JSON.stringify({
                            guid: job.data.guid,
                            sensor: sensor,
                            node: 'rsrq',
                            nodeType: 'singular',
                            alias: [''],
                        }))
                    }
                    if (entry.loc) { // GPS location
                        if (entry.loc[0] != null && entry.loc[1] != null && entry.loc[2] != null) {
                            locationUpdate = JSON.stringify({
                                lat: entry.loc[0],
                                long: entry.loc[1],
                                altitude: entry.loc[2],
                            })
                        }
                    }
                })
            } else {
                job.data.v[sensor].forEach((entry) => {
                    const measuredAt = deviceTimestampToDate(entry.ts)
                    timestamps.push(measuredAt)
                    if (!measuredAt) {
                        console.warn('[measurement-batch] Skipping sample with invalid device timestamp', {
                            guid: job.data.guid,
                            sensor,
                            ts: entry.ts,
                        })
                        return
                    }
                    Object.keys(entry).forEach((type) => {
                        if (type !== 'ts') {
                            if (typeof entry[type] === 'object' && entry[type] !== null) {
                                entry[type].forEach((dataPoint, index) => {
                                    const id = new ObjectId()
                                    docArray.push({
                                        metadata: {
                                            id: id,
                                            guid: job.data.guid,
                                            sensor: sensor,
                                            type: type + ':' + index,
                                        },
                                        timestamp: measuredAt,
                                        data: dataPoint
                                    })
                                })
                                if (entry[type].length > 0) {
                                    metadataSet.add(JSON.stringify({
                                        guid: job.data.guid,
                                        sensor: sensor,
                                        node: type,
                                        nodeType: 'array',
                                        alias: Array(entry[type].length).fill(""),
                                    }))
                                }
                            } else {
                                metadataSet.add(JSON.stringify({
                                    guid: job.data.guid,
                                    sensor: sensor,
                                    node: type,
                                    nodeType: 'singular',
                                    alias: [''],
                                }))
                                if (entry[type] === null)
                                    console.log('Entry is null, inserting anyways...')
                                const id = new ObjectId()
                                docArray.push({
                                    metadata: {
                                        id: id,
                                        guid: job.data.guid,
                                        sensor: sensor,
                                        type: type,
                                    },
                                    timestamp: measuredAt,
                                    data: entry[type]
                                })
                            }
                        }
                    })
                })
            }
        })

        /**
         * Begin REST push to third party API
         */
        console.log('Device/Organization Search: Checking to see if data should be forwarded...')
        let device = await database.collection('devices').findOne({
            "serial": { $regex: new RegExp(job.data.guid), $options: 'i' } // Case-insensitive matching
        });

        if (device) {
            let organization = await database.collection('organizations').findOne({ "name": device.organizationName })
            if (organization) {
                if (organization.webService !== 'None') {
                    console.log('Data needs to be forwarded.')
                    if (organization.webAddress !== '' && organization.webAddress !== null && organization.webAddress !== undefined && organization.webAddress !== 'undefined') {

                        let newAddress = organization.webAddress
                        if (typeof newAddress == 'string' && newAddress.includes('%GUID%')) {
                            newAddress = newAddress.replace('%GUID%', job.data.guid)
                        }
                        console.log('Organization\'s forwarding address: ' + newAddress)

                        // Calibration and spike filtering change this clone only.
                        // Backup packets are calibrated but do not advance live filter state.
                        const forwardingBody = await applyCalibrations(
                            database,
                            job.data.guid,
                            job.data.body,
                            {
                                isBackup,
                            }
                        );

                        console.log('[CALIBRATION] Final forwarding payload:');
                        console.dir(forwardingBody, { depth: null });

                        try {
                            let res = null;

                            if (organization.secretKey !== null && organization.secretKey !== undefined && organization.secretKey !== 'None' && organization.secretKey !== 'undefined' && organization.secretKey !== '') {
                                console.log('Secret key: ' + organization.secretKey)
                                console.log('Forwarding data...')
                                res = await axios.post(newAddress, JSON.stringify(forwardingBody), {
                                    headers: {
                                        'x-api-key': organization.secretKey,
                                        'Content-Type': 'application/json'
                                    }
                                });
                            }
                            else {
                                console.log('No secret key found. Proceeding without it.')
                                console.log('Forwarding data...')
                                res = await axios.post(newAddress, JSON.stringify(forwardingBody), {
                                    headers: {
                                        'Content-Type': 'application/json'
                                    }
                                });
                            }

                            let data = res.data;
                            if (res.status != 200) {
                                console.error('Forwarding failed.')
                            }
                            else {
                                console.log('Forwarding successful!')
                            }
                            // console.log('DATA')
                            // console.log(data);
                        } catch (e) {
                            console.log('Something went wrong when forwarding to webhook')
                            console.log(e)
                        }
                    }
                    else {
                        console.log('No forwarding address found. Continuing...')
                    }

                }
                else {
                    console.log('Data does not need to be forwarded. Continuing...')
                }
            }
            else {
                console.error('Organization Search: Error finding organization from device in the database.')
                // console.log(device)
            }
        }
        else {
            console.error('Device Search: Error finding device in database for forwarding.')
            // console.log(job.data)
        }
        // END DATA FORWARDING CODE

        const sensorArray = []
        // console.log('metadata set', metadataSet)
        const currSensors = await database.collection('sensors').find({ guid: job.data.guid }).toArray()
        metadataSet.forEach((metadata) => {
            const parsedData = JSON.parse(metadata)
            const dupeCheck = currSensors.findIndex((s) => {
                return s.guid === parsedData.guid && s.sensor === parsedData.sensor && s.node === parsedData.node
            })
            //console.log(dupeCheck)
            if (dupeCheck === -1) {
                sensorArray.push(parsedData)
            }
        })
        if (sensorArray.length > 0) {
            console.log('Sensors: New sensor(s) to add', sensorArray)
            await database.collection('sensors').insertMany(sensorArray)
        }
        if (locationUpdate != '') {
            const location = JSON.parse(locationUpdate)
            
            console.log('Device Configuration: Pushing updates to device configuration doc, ', location)
            const results = await database.collection('devices').updateOne({ 'serial': job.data.guid }, { // Sometimes the LAT/LONG can be empty or not sent in the POST
                $set: location
            })
            // console.log("Device Configuration: Result from update of device doc, ", results)
        }
        if (fw || hw || pn) {
            let systemData = {}
            if (fw)
                systemData.fw = fw
            if (hw)
                systemData.hw = hw
            if (pn)
                systemData.pn = pn

            console.log('Device Configuration: Pushing updates to device configuration doc:', systemData)

            const results = await database.collection('devices').updateOne({ 'serial': job.data.guid }, {
                $set: systemData,
            })
            // console.log("Device Configuration: Result from update of device doc: ", results)
        }

        // TODO search for ID of document for GUID and use that as the primary key instead of the GUID
        if (body.cfg) {
            // Add the configuration to the device's configuration array
            let deviceConfigObject = {}
            deviceConfigObject.date = new Date(now)
            deviceConfigObject.config = {}
            deviceConfigObject.config.network = body.cfg.htp
            deviceConfigObject.config.modem = body.cfg.mod
            deviceConfigObject.config.general = body.cfg.gen
            deviceConfigObject.config.numSensors = body.cfg.numSens
            deviceConfigObject.config.sensors = body.cfg.sens

            console.log('Device Configuration: Pushing updates to device configuration doc:', deviceConfigObject)
            const results = await database.collection('devices').updateOne({ 'serial': job.data.guid }, { // TODO: Update query for GUID search
                $push: { deviceConfigs: deviceConfigObject }
            })
            console.log("Device Configuration: Result from update of device doc: ", results)
        }
        else console.log("Device Configuration: No configuration keys saved.")

        // docArray still holds the original device values. Spike-filter
        // rejections apply only to the forwarding payload, so historical and
        // backup readings are inserted here.
        // Dedupe inside the payload first, then insert the batch together so
        // an alert scan cannot observe a partially written backup.
        const uniqueDocs = dedupeMeasurements(docArray)

        if (uniqueDocs.length > 0) {
            const insertResult = await insertMeasurementBatch(mongoClient, collection, uniqueDocs)
            console.log('[measurement-batch] Inserted measurements', {
                guid: job.data.guid,
                backup: isBackup,
                candidates: uniqueDocs.length,
                inserted: insertResult.inserted,
                transactional: insertResult.transactional,
            })
        }
        else console.log("Data: No data to be inserted/received")
        console.log("Worker: Finished")
    }
    catch (e) {
        console.log('An error occurred at some point during this job.')
        console.log('Job information:\n')
        console.log(JSON.stringify(job, null, 4))
        console.log('\nError that occurred:\n')
        console.log(e)
        console.log("Worker Finished")
    }

})

function sanitizeGuid(p_guid) {
    return p_guid.replace(/[^a-z0-9-]/gi, ''); // Keeps letters, numbers, and dashes
}

function parseSensorType(type) {
    if (!type || typeof type !== 'string') {
        return {
            key: type,
            index: null
        };
    }

    const parts = type.split(':');

    if (parts.length === 2) {
        const index = Number(parts[1]);

        if (Number.isInteger(index)) {
            return {
                key: parts[0],
                index
            };
        }
    }

    return {
        key: type,
        index: null
    };
}

function applyCompiledCalibration(compiled, symbol, rawValue) {
    if (rawValue === null || rawValue === undefined) {
        return rawValue;
    }

    if (typeof rawValue === 'object') {
        return rawValue;
    }

    const value = compiled.evaluate({
        [symbol]: rawValue
    });

    // Non-finite formula output must not enter the spike-filter windows.
    return isValidCalibratedNumber(value) ? value : null;
}

function buildFilterSignature(calibration) {
    const filter = calibration.dataSpikeFilter || {};

    return JSON.stringify({
        formulaString: calibration.formulaString || '',
        startDate: calibration.startDate || null,
        endDate: calibration.endDate || null,
        enabled: filter.enabled === true,
        deltaType: filter.deltaType || 'absolute',
        maxDelta: filter.maxDelta ?? null,
    });
}

async function getSpikeFilterState(database, guid, sensor, type, calibration) {
    const saved = await loadSpikeFilterState(database, guid, sensor, type);
    const currentSignature = buildFilterSignature(calibration);

    if (saved && saved.filterSignature === currentSignature) {
        return {
            state: createDataSpikeFilterState({
                acceptedWindow: saved.acceptedWindow,
                candidateWindow: saved.candidateWindow,
            }),
            lastTimestamp: saved.lastTimestamp
                ? new Date(saved.lastTimestamp).getTime()
                : null,
            filterSignature: currentSignature,
            stateChanged: false,
        };
    }

    // Do not evaluate new readings against state produced by different settings.
    if (saved) {
        console.log('[DATA_SPIKE_FILTER] Configuration changed; resetting state', {
            guid,
            sensor,
            type,
        });
        await resetSpikeFilterState(database, guid, sensor, type);
    }

    return {
        state: createDataSpikeFilterState(),
        lastTimestamp: null,
        filterSignature: currentSignature,
        stateChanged: false,
    };
}

function extractForwardingChannelReadings(calibratedBody, sensor, type) {
    if (!calibratedBody?.v || !Array.isArray(calibratedBody.v[sensor])) {
        return [];
    }

    const { key, index } = parseSensorType(type);
    const readings = [];

    calibratedBody.v[sensor].forEach((entry, originalIndex) => {
        if (!entry || typeof entry !== 'object') {
            return;
        }
        if (entry.ts === undefined || entry[key] === undefined) {
            return;
        }

        let rawValue;
        if (index !== null) {
            if (!Array.isArray(entry[key]) || index < 0 || index >= entry[key].length) {
                return;
            }
            rawValue = entry[key][index];
        } else if (Array.isArray(entry[key])) {
            // Whole-array formulas are calibrated before this per-channel pass.
            return;
        } else {
            rawValue = entry[key];
        }

        readings.push({
            originalIndex,
            timestamp: entry.ts,
            rawValue,
            key,
            index,
        });
    });

    return readings;
}

function writeForwardingChannelValue(calibratedBody, sensor, reading, forwardingValue) {
    const original = calibratedBody.v[sensor][reading.originalIndex];
    const nextEntry = { ...original };

    if (reading.index !== null) {
        const nextArray = [...nextEntry[reading.key]];
        nextArray[reading.index] = forwardingValue;
        nextEntry[reading.key] = nextArray;
    } else {
        nextEntry[reading.key] = forwardingValue;
    }

    calibratedBody.v[sensor][reading.originalIndex] = nextEntry;
}

/**
 * Calibrate every element of an array when the formula names the array
 * without a channel index. Spike-filter state is per exact channel, so this
 * path does not read or write it.
 */
function calibrateUnindexedArrayEntries(calibratedBody, sensor, key, symbol, compiled, calibration) {
    const entries = calibratedBody?.v?.[sensor];
    if (!Array.isArray(entries)) {
        return false;
    }

    let applied = false;
    calibratedBody.v[sensor] = entries.map((entry) => {
        if (!entry || typeof entry !== 'object' || !Array.isArray(entry[key])) {
            return entry;
        }

        applied = true;
        const measuredAt = deviceTimestampToDate(entry.ts);
        if (!measuredAt || !isCalibrationTimestampInRange(entry.ts, calibration)) {
            return entry;
        }

        const nextEntry = { ...entry };
        nextEntry[key] = entry[key].map((value) => {
            try {
                return applyCompiledCalibration(compiled, symbol, value);
            } catch (error) {
                console.error('[CALIBRATION_FORWARDING_VALUE_ERROR]', {
                    sensor,
                    timestamp: entry.ts,
                    rawValue: value,
                    error: error.message,
                });
                return null;
            }
        });
        return nextEntry;
    });

    return applied;
}

/**
 * Apply one calibration, then the optional Data Spike Filter, to one channel
 * of the forwarding payload. Raw MongoDB documents are not modified.
 *
 * Backup packets may be calibrated but never advance live filter state.
 * A timestamp that is not newer than the persisted live timestamp does not
 * advance filter state either, and its calibrated value is forwarded as-is.
 */
async function applyCalibrationToForwardingChannel(
    database,
    calibratedBody,
    guid,
    sensorConfig,
    calibration,
    compiled,
    options = {}
) {
    const sensor = sensorConfig.sensor;
    const type = sensorConfig.type;
    const symbol = sensorConfig.symbol || 'x';
    const parsedType = parseSensorType(type);

    if (parsedType.index === null) {
        const calibratedArray = calibrateUnindexedArrayEntries(
            calibratedBody,
            sensor,
            parsedType.key,
            symbol,
            compiled,
            calibration
        );
        if (calibratedArray && isDataSpikeFilterEnabled(calibration.dataSpikeFilter)) {
            console.warn('[DATA_SPIKE_FILTER] Array formula has no channel index; calibrated each element and left spike-filter state unchanged', {
                guid,
                sensor,
                type,
            });
        }
    }

    const readings = extractForwardingChannelReadings(calibratedBody, sensor, type);

    if (!readings.length) {
        return;
    }

    readings.sort((a, b) => {
        const byTime = compareDeviceTimestamps(a.timestamp, b.timestamp);
        if (byTime !== 0) {
            return byTime;
        }
        return a.originalIndex - b.originalIndex;
    });

    const filter = calibration.dataSpikeFilter;
    const filterEnabled = isDataSpikeFilterEnabled(filter);
    const isBackup = options.isBackup === true;
    let stateInfo = null;

    if (filterEnabled && !isBackup) {
        stateInfo = await getSpikeFilterState(database, guid, sensor, type, calibration);
    }

    for (const reading of readings) {
        const measuredAt = deviceTimestampToDate(reading.timestamp);
        if (!measuredAt) {
            continue;
        }

        // Outside the effective dates, keep the raw forwarding value.
        if (!isCalibrationTimestampInRange(reading.timestamp, calibration)) {
            continue;
        }

        let calibratedValue;
        try {
            calibratedValue = applyCompiledCalibration(compiled, symbol, reading.rawValue);
        } catch (error) {
            console.error('[CALIBRATION_FORWARDING_VALUE_ERROR]', {
                guid,
                sensor,
                type,
                timestamp: reading.timestamp,
                rawValue: reading.rawValue,
                error: error.message,
            });
            calibratedValue = null;
        }

        let forwardingValue = calibratedValue;

        if (filterEnabled) {
            const readingTimestampMs = measuredAt.getTime();
            const step = selectForwardingValue({
                isBackup,
                calibratedValue,
                state: stateInfo ? stateInfo.state : createDataSpikeFilterState(),
                filter,
                readingTimestampMs,
                lastTimestampMs: stateInfo ? stateInfo.lastTimestamp : null,
            });

            // Backup and stale readings keep the calibrated value. Only a live
            // reading that advances state can be withheld as a spike.
            forwardingValue = step.forwardingValue;

            if (step.advanced && stateInfo) {
                // Record the timestamp even when the calibrated value was
                // invalid, so the same older packet cannot later seed state.
                stateInfo.lastTimestamp = readingTimestampMs;
                stateInfo.stateChanged = true;
                console.log('[DATA_SPIKE_FILTER]', {
                    guid,
                    sensor,
                    type,
                    timestamp: reading.timestamp,
                    deltaType: filter.deltaType || 'absolute',
                    maxDelta: filter.maxDelta,
                    raw: reading.rawValue,
                    calibrated: calibratedValue,
                    forwarded: forwardingValue,
                    rejected: step.rejected,
                    rebased: step.rebased,
                    acceptedWindow: stateInfo.state.acceptedWindow,
                    candidateWindow: stateInfo.state.candidateWindow,
                });
            } else if (!isBackup) {
                console.warn('[DATA_SPIKE_FILTER] Stale/duplicate reading does not advance state', {
                    guid,
                    sensor,
                    type,
                    timestamp: reading.timestamp,
                    lastTimestamp: stateInfo ? stateInfo.lastTimestamp : null,
                });
            }
        }

        writeForwardingChannelValue(calibratedBody, sensor, reading, forwardingValue);
    }

    if (
        filterEnabled &&
        !isBackup &&
        stateInfo &&
        stateInfo.stateChanged &&
        stateInfo.lastTimestamp !== null
    ) {
        await saveSpikeFilterState(
            database,
            guid,
            sensor,
            type,
            stateInfo.state,
            stateInfo.lastTimestamp,
            stateInfo.filterSignature
        );
    }
}

async function applyCalibrations(database, guid, body, options = {}) {
    const calibratedBody = JSON.parse(JSON.stringify(body));

    const calibrations = await database.collection('formulas').find({
        guid,
        type: 'calibration',
        deleteRequested: { $ne: true }
    }).toArray();

    if (!calibrations.length) {
        return calibratedBody;
    }

    console.log('[CALIBRATION] Active calibration count:', calibrations.length, 'guid:', guid);

    for (const calibration of calibrations) {
        try {
            if (!calibration.formulaString || !Array.isArray(calibration.sensors)) {
                continue;
            }

            const compiled = math.compile(calibration.formulaString);

            console.log('[CALIBRATION] Applying formula', {
                guid,
                formulaId: calibration._id?.toString(),
                formulaString: calibration.formulaString,
                sensors: calibration.sensors,
                dataSpikeFilter: calibration.dataSpikeFilter ?? null,
            });

            for (const sensorConfig of calibration.sensors) {
                await applyCalibrationToForwardingChannel(
                    database,
                    calibratedBody,
                    guid,
                    sensorConfig,
                    calibration,
                    compiled,
                    options
                );
            }
        } catch (error) {
            console.error('[CALIBRATION_FORWARDING_ERROR]', {
                guid,
                formulaId: calibration._id,
                formulaString: calibration.formulaString,
                error: error.message
            });
        }
    }

    return calibratedBody;
}