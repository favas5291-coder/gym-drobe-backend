"use strict";
module.exports = async function reviewPhoto(input) {
  if (input === "") return null;
  if (typeof input !== "string" || input.length > 867000 ||
      !/^data:image\/(jpeg|png|webp);base64,[0-9a-zA-Z+/]+=*$/.test(input)) throw Error("Bad file");
  const image = require("sharp")(Buffer.from(input.split(",")[1], "base64"), {
    limitInputPixels: 16000000, failOn: "warning",
  });
  const info = await image.metadata();
  if (!["jpeg", "png", "webp"].includes(info.format) || info.pages > 1) throw Error("Unsupported photo");
  // Bake in orientation, remove EXIF including GPS, never serve original bytes.
  return image.rotate().resize(960, 960, { fit: "inside", withoutEnlargement: true })
    .webp({ quality: 78 }).toBuffer();
};
