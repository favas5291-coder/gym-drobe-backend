"use strict";

// Only used in $setOnInsert. Re-importing a connected site must never
// overwrite its existing approval, supplier, preview or pause settings.
function importApproval(input, values, origin, actor, ready) {
  const publish = input.publishOnImport === true;
  if (publish && (!ready || input.importOnly !== false || input.confirmContent !== true ||
      values.currency !== "INR" || values.autoPublish !== true || values.dispatchConfirmed !== true ||
      !values.importNew || !values.syncPrice || !values.syncStock || values.mrpRequired !== true ||
      !values.interval || !actor)) {
    throw Object.assign(Error("Confirm listing rights and a verified direct supplier with INR prices, stock and price sync before publishing."), { status:400 });
  }
  return {
    awaitingPublication: input.importOnly === true,
    releaseWhenReady: input.importOnly !== true && values.autoPublish === true,
    ...(input.confirmContent === true ? {
      cataloguePermission: {
        approvedBy:actor, approvedAt:new Date(), supplier:input.supplier, origin,
        ...(publish ? {showPending:true} : {}),
      },
    } : {}),
  };
}
module.exports = { importApproval };
