"use strict";

// Local process only. A slow quote may defer an optional reader, never the
// primary lane, an in-flight job or the payment/reconciliation workers.
let quotes = 0, readers = 0;
function beginQuote() {
  quotes++;
  let finished = false;
  // Never hold background capacity indefinitely on a disconnected client.
  const expiry = setTimeout(done, 15000).unref();
  function done() {
    if (!finished) quotes--;
    finished = true;
    clearTimeout(expiry);
  }
  return done;
}

async function readPage(work, optional = false) {
  if (optional && quotes) return false;
  readers++;
  try { return await work(); }
  finally { readers--; }
}

module.exports = { beginQuote, readPage, activeReaders: () => readers };
