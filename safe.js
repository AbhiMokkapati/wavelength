const fs = require('fs');

// Write to a temp file then rename over the target, so a crash or power loss mid-write can never leave a truncated
// playlists.json / settings.json behind (readJson would treat that as "no data" and the next save would erase it).
function writeAtomicSync(target, text) {
  const tmp = target + '.tmp';
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, target);
}

async function writeAtomic(target, text) {
  const tmp = target + '.tmp';
  await fs.promises.writeFile(tmp, text);
  await fs.promises.rename(tmp, target);
}

// art keys are 16 hex chars from sha(); anything else in a media://art/ URL must never reach path.join
const isArtKey = (k) => typeof k === 'string' && /^[0-9a-f]{16}$/.test(k);

module.exports = { writeAtomicSync, writeAtomic, isArtKey };
