/*
    Description: Shared pieces of device data ingestion, used by the API route
                 and the worker. The code was moved out of the
                 POST /api/device/:p_guid route in index.js unchanged.
    License: MIT
    Author: neatMon, Inc.
*/

/*
** Builds the job document queued for the worker from a node payload.
** backup: true for payloads unpacked from a backup file (adds "backup": true).
*/
function buildJobDoc(guid, body, now, length, backup) {
    let m_date = new Date(now.toISOString()); // Convert to ISO format

    // If these are not included in the body, they will not be used in the db insert
    var m_hw_id = body.hw;
    var m_fw_id = body.fw;
    var m_pn_id = body.pn;

    const doc = {
        "guid": guid,
        "hw": m_hw_id,
        "fw": m_fw_id,
        "pn": m_pn_id,
        "d": m_date,
        "cfg": body.cfg,
        "s": body.s,
        "v": body.v,
        "body": body,
        "length": length,
        'now': now,
    }
    if (backup) doc.backup = true;

    return doc;
}

/*
** Control request responses ("ctrl") from a node payload: marks each control as
** executed in controlQueue so it is not sent again.
*/
function applyControlAcks(database, guid, controlsExecuted) {
    // Update controlQueue documents by setting the executed field with a timestamp and setting the status field
    // Adding a timestamp to the executed field prevents the control from being sent again
    if (controlsExecuted && Object.keys(controlsExecuted).length > 0) {
        console.log("Control Record(s): ");

        // Loop through each control response object
        controlsExecuted.forEach((ctrlResp) => {
            const controlShortId = ctrlResp.id;  // Use the short_id to identify the controlQueue document

            // Proceed only if a valid controlShortId exists
            if (controlShortId?.length) {
                const controlDate = new Date(ctrlResp.ts * 1000);
                const controlStat = ctrlResp.stat;  // Get the status of the control acknowledgment

                console.log("\tShort Object ID " + controlShortId);
                console.log("\t\tDate    \t" + controlDate);
                console.log("\t\tStatus  \t" + controlStat);

                // Update the controlQueue record by setting the executed timestamp and status
                const updateResult = database.collection('controlQueue').updateOne({
                    short_id: controlShortId,
                    guid: guid
                }, {
                    $set: {
                        executed: controlDate,  // Set executed timestampt to prevent re-sending
                        stat: controlStat       // Update control status
                    }
                });

                // If no matching document is found, log a warning message
                if (updateResult.modifiedCount === 0) {
                    console.log("Control document not found in controlQueue");
                }
                else {
                    console.log("\tControl document updated in controlQueue");
                }
            }
            else {
                console.log("Warning: Received control without a short_id");
            }
        });
    }
}

/*
** Command request response ("cfg") from a node payload: marks the command as
** executed in commandQueue so it is not sent again.
*/
function applyCommandAck(database, guid, commandExecuted) {
    // If there are executed commands, update their executed field with a timestamp in the commandQueue
    // Adding a timestamp to the executed field prevents the command from being sent again
    if (commandExecuted && Object.keys(commandExecuted).length > 0) {

        // Use the short_id to identify the commandQueue document
        const commandShortId = commandExecuted.id;  // last 5 digits of the event ID for identification

        // Proceed only if a valid commandShortId exists
        if (commandShortId) {
            const commandDate = new Date(commandExecuted.ts * 1000);
            const commandStat = commandExecuted.stat;  // Get the status of the command acknowledgment

            console.log("Command Record(s): ");
            console.log("\tShort Object ID " + commandShortId);
            console.log("\t\tDate    \t" + commandDate);
            console.log("\t\tStatus  \t" + commandStat);

            // Search for the matching command document in the database by short ID and GUID
            console.log("Searching for database record with short ID " + commandShortId + " and GUID " + guid);

            // Update the commandQueue record by setting the executed timestamp and status
            const updateResult = database.collection('commandQueue').updateOne({
                short_id: commandShortId,
                guid: guid
            }, {
                $set: {
                    executed: commandDate,  // Set executed timestamp to prevent re-sending
                    stat: commandStat       // Update command status
                }
            });

            // If no matching document is found, log a warning message
            if (updateResult.modifiedCount != 0) {
                console.log("\tCommand document updated in commandQueue");
            }
            else {
                console.log("\tCommand document not found in commandQueue");
            }
        }
        else {
            console.log("Warning: Received command without a short_id");
        }
    }
}

module.exports = {
    buildJobDoc,
    applyControlAcks,
    applyCommandAck
};
