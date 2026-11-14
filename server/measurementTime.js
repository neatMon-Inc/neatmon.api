/**
 * Device payloads stamp each sample with `ts` as Unix seconds.
 * Some buffered clients send milliseconds. Values at or above 1e11 are
 * already milliseconds; smaller finite values are seconds.
 */
function deviceTimestampToDate(ts) {
    if (ts instanceof Date) {
        return Number.isNaN(ts.getTime()) ? null : ts
    }

    const numeric = typeof ts === 'number' ? ts : Number(ts)
    if (!Number.isFinite(numeric)) {
        return null
    }

    const milliseconds = Math.abs(numeric) >= 1e11 ? numeric : numeric * 1000
    const date = new Date(milliseconds)
    return Number.isNaN(date.getTime()) ? null : date
}

function isBackupPayload(jobData) {
    if (!jobData || typeof jobData !== 'object') {
        return false
    }
    if (jobData.backup === true || jobData.backup === 'true') {
        return true
    }
    const body = jobData.body
    return Boolean(body && (body.backup === true || body.backup === 'true'))
}

function measurementKey(doc) {
    const time = doc?.timestamp instanceof Date ? doc.timestamp.getTime() : Number.NaN
    return [
        doc?.metadata?.guid ?? '',
        doc?.metadata?.sensor ?? '',
        doc?.metadata?.type ?? '',
        Number.isFinite(time) ? String(time) : '',
    ].join('|')
}

/** Keep the first sample when one payload repeats a measurement timestamp. */
function dedupeMeasurements(docs = []) {
    const seen = new Set()
    const unique = []
    for (const doc of docs) {
        const key = measurementKey(doc)
        if (seen.has(key)) {
            continue
        }
        seen.add(key)
        unique.push(doc)
    }
    return unique
}

const transactionUnsupported = (error) => (
    /replica set|Transaction numbers|transactions are not supported/i.test(String(error?.message || error))
)

/**
 * Insert a payload's measurements together so an alert scan cannot observe
 * a partially written backup. Falls back to a plain insert when the server
 * is not a replica set.
 */
async function insertMeasurementBatch(mongoClient, collection, docs) {
    if (!Array.isArray(docs) || docs.length === 0) {
        return { inserted: 0, transactional: false }
    }

    const write = async (session) => {
        const pending = []
        for (const doc of docs) {
            const existing = await collection.findOne({
                'metadata.guid': doc.metadata.guid,
                'metadata.sensor': doc.metadata.sensor,
                'metadata.type': doc.metadata.type,
                timestamp: doc.timestamp,
            }, session ? { session } : undefined)
            if (!existing) {
                pending.push(doc)
            }
        }
        if (pending.length === 0) {
            return 0
        }
        await collection.insertMany(pending, session ? { session, ordered: true } : { ordered: true })
        return pending.length
    }

    if (!mongoClient || typeof mongoClient.startSession !== 'function') {
        const inserted = await write(null)
        return { inserted, transactional: false }
    }

    const session = mongoClient.startSession()
    try {
        let inserted = 0
        await session.withTransaction(async () => {
            inserted = await write(session)
        })
        return { inserted, transactional: true }
    } catch (error) {
        if (!transactionUnsupported(error)) {
            throw error
        }
        console.warn('[measurement-batch] Transactions unavailable; inserting without a transaction', error?.message || error)
        const inserted = await write(null)
        return { inserted, transactional: false }
    } finally {
        await session.endSession()
    }
}

module.exports = {
    deviceTimestampToDate,
    isBackupPayload,
    dedupeMeasurements,
    insertMeasurementBatch,
}
