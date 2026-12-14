import 'dotenv/config';
import { SERVER_BASE_URL, USERNAME, PASSWORD } from './utils.mjs';
import { readFileSync } from 'fs';
import { basename, extname } from 'path';

/**
 * Creates an image bulletin in Cablecast CG by uploading a picture file.
 *
 * The workflow is:
 *   1. GET  /CablecastCGAPI/v1/zones          - Find the zone to put the bulletin in
 *   2. POST /CablecastCGAPI/v1/bulletins      - multipart/form-data upload of the image.
 *                                               Creates a Picture bulletin (in its own group) with
 *                                               Status "Uploaded".
 *   3. GET  /CablecastCGAPI/v1/bulletins/{id} - Fetch the full bulletin
 *   4. PUT  /CablecastCGAPI/v1/bulletins/{id} - Save it with a schedule. This moves it out of
 *                                               "Uploaded" and into the normal lifecycle.
 *
 * Things to know about the CG API:
 *   - It lives at /CablecastCGAPI (not /cablecastapi) and uses PascalCase JSON, except for
 *     the identifier, which is lowercase "id".
 *   - A freshly uploaded bulletin has Status "Uploaded" and will NEVER air until it is saved
 *     with a PUT. This is what the CG web UI does when you click Save in the bulletin editor.
 *   - PUT replaces the whole bulletin, so always GET it first and send the full object back.
 *   - The image part must carry an image/* Content-Type. The server treats
 *     application/octet-stream as a zip package, not an image.
 *   - The image is resized to the zone's graphics dimensions and stored as a JPEG.
 *   - After the PUT the status will be "Queued" if the user has the Auto Authorize Bulletins
 *     right in the zone, otherwise "Hold" (waiting for approval). The CG schedule manager then
 *     moves Queued bulletins to "Current" when they're within their schedule.
 *
 * Usage:
 *   node image-bulletin.mjs <path-to-image> <zone-id-or-name> [days]
 *
 *   days: how many days the bulletin should run, starting today (default 7).
 *
 * Run with no zone to list the available zones:
 *   node image-bulletin.mjs ./flyer.png
 *
 * Example:
 *   node image-bulletin.mjs ./flyer.png "Main Zone" 14
 *
 * Set CG_SERVER_BASE_URL in .env if Cablecast CG is on a different host than Cablecast.
 */

const CG_BASE_URL = `${process.env.CG_SERVER_BASE_URL ?? SERVER_BASE_URL}/CablecastCGAPI/v1`;
const AUTH_HEADER = `Basic ${btoa(`${USERNAME}:${PASSWORD}`)}`;

const IMAGE_MIME_TYPES = {
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.png': 'image/png',
    '.gif': 'image/gif',
    '.bmp': 'image/bmp',
    '.tif': 'image/tiff',
    '.tiff': 'image/tiff',
};

async function cgRequest(endpoint, method = 'GET', body) {
    const response = await fetch(`${CG_BASE_URL}${endpoint}`, {
        method,
        headers: {
            'Authorization': AUTH_HEADER,
            'Accept': 'application/json',
            // Let fetch set the multipart boundary when body is FormData
            ...(body instanceof FormData ? {} : { 'Content-Type': 'application/json' }),
        },
        body: body instanceof FormData ? body : body ? JSON.stringify(body) : undefined,
    });

    if (!response.ok) {
        throw new Error(`${method} ${endpoint} failed: ${response.status} ${response.statusText}\n${await response.text()}`);
    }
    return response.json();
}

// The CG API sends DateTimes as server-local time without an offset, e.g. "2026-12-14T00:00:00".
// Do the date math on the string so the JS process's timezone never shifts the value.
function endOfDayAfter(dateTimeString, daysToAdd) {
    const [year, month, day] = dateTimeString.slice(0, 10).split('-').map(Number);
    const end = new Date(Date.UTC(year, month - 1, day + daysToAdd));
    return `${end.toISOString().slice(0, 10)}T23:59:59`;
}

async function main() {
    const [filePath, zoneArg, daysArg = '7'] = process.argv.slice(2);
    const days = parseInt(daysArg, 10);

    if (!filePath) {
        console.error('Usage: node image-bulletin.mjs <path-to-image> <zone-id-or-name> [days]');
        process.exit(1);
    }

    const mimeType = IMAGE_MIME_TYPES[extname(filePath).toLowerCase()];
    if (!mimeType) {
        console.error(`Unsupported image type: ${extname(filePath)}. Supported: ${Object.keys(IMAGE_MIME_TYPES).join(', ')}`);
        process.exit(1);
    }

    if (Number.isNaN(days) || days < 1) {
        console.error('days must be a whole number of 1 or more');
        process.exit(1);
    }

    // Step 1: Find the zone
    const zones = await cgRequest('/zones');
    const zone = zones.find(z => String(z.id) === zoneArg || z.ZoneName === zoneArg);

    if (!zone) {
        if (zoneArg) console.error(`Zone not found: ${zoneArg}\n`);
        console.log('Available zones:');
        for (const z of zones) {
            console.log(`  ${z.id}\t${z.ZoneName}\t(${z.ZoneType}, ${z.GraphicsWidth}x${z.GraphicsHeight})`);
        }
        process.exit(zoneArg ? 1 : 0);
    }

    if (zone.ZoneType === 'Crawl') {
        console.error(`Zone "${zone.ZoneName}" is a Crawl zone, which can't hold image bulletins.`);
        process.exit(1);
    }

    console.log(`Zone: ${zone.ZoneName} (ID ${zone.id}, ${zone.GraphicsWidth}x${zone.GraphicsHeight})`);

    // Step 2: Upload the image. Form fields:
    //   uploadparams - JSON UploadBulletinParams { ZoneID, SameGroup }
    //   file         - the image, with an image/* Content-Type
    // An optional "bulletin" field (JSON Bulletin) can supply initial properties instead of the defaults.
    const fileName = basename(filePath);
    const form = new FormData();
    form.append('uploadparams', JSON.stringify({ ZoneID: zone.id, SameGroup: false }));
    form.append('file', new Blob([readFileSync(filePath)], { type: mimeType }), fileName);

    console.log(`Uploading ${fileName}...`);
    const uploadResult = await cgRequest('/bulletins', 'POST', form);
    const uploaded = uploadResult.Bulletins[0];
    console.log(`Created bulletin ${uploaded.id} (Status: ${uploaded.Status})`);

    // Step 3: Get the full bulletin. PUT replaces every field, so start from the server's copy.
    const bulletin = await cgRequest(`/bulletins/${uploaded.id}`);

    // Step 4: Set the schedule and save. The upload defaults DateTimeOff to the end of today,
    // so extend it. Leaving Status as "Uploaded" is fine: the PUT moves it to Queued (or Hold).
    bulletin.DateTimeOff = endOfDayAfter(bulletin.DateTimeOn, days - 1);

    const saved = await cgRequest(`/bulletins/${bulletin.id}`, 'PUT', bulletin);

    console.log('');
    console.log('Image bulletin created!');
    console.log(`  Bulletin ID: ${saved.id}`);
    console.log(`  Description: ${saved.Description}`);
    console.log(`  Runs:        ${saved.DateTimeOn} to ${saved.DateTimeOff}`);
    console.log(`  Status:      ${saved.Status}`);
    if (saved.Status === 'Hold') {
        console.log('  This user lacks Auto Authorize Bulletins in this zone; the bulletin needs approval before it airs.');
    }
}

main().catch(error => {
    console.error(error);
    process.exit(1);
});
