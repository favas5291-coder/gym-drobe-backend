const { createHash } = require("node:crypto");
const Address =
  require("../../models/Address");


const ADDRESS_FIELDS = [
  "fullName",
  "email",
  "phone",
  "addressLine",
  "landmark",
  "locality",
  "district",
  "city",
  "state",
  "pincode",
  "label",
];


// Keep unit numbers, punctuation, contact details and labels distinct. Only
// normalize formatting differences. Never accept an address key from a client.
function addressKey(user, address) {
  const fields = ADDRESS_FIELDS.map((field) => {
    const value = String(address[field] ?? "").trim().replace(/\s+/g, " ").toLowerCase();
    return field === "label" && !value ? "home" : value;
  });
  return createHash("sha256").update(JSON.stringify([String(user), ...fields])).digest("hex");
}

async function matchingAddress(user, key, exceptId) {
  // Older records have no addressKey. Compare only this owner's legacy
  // candidates in memory without altering or merging their stored data.
  const candidates = await Address.find({
    user,
    ...(exceptId ? { _id: { $ne: exceptId } } : {}),
    $or: [{ addressKey: key }, { addressKey: { $exists: false } }],
  }).sort({ isDefault: -1, createdAt: -1 });
  return candidates.find((value) => addressKey(user, value) === key);
}

function duplicateEdit(res) {
  return res.status(409).json({
    success: false,
    message: "This address is already saved. Choose it from your saved addresses.",
  });
}

async function clearOtherDefaults(user, address) {
  if (address.isDefault) {
    await Address.updateMany(
      { user, _id: { $ne: address._id }, isDefault: true },
      { $set: { isDefault: false } },
    );
  }
}

// ======================================================
// CLEAN INPUT
// ======================================================

function cleanAddressInput(
  input = {},
  partial = false
) {
  const result = {};


  ADDRESS_FIELDS.forEach(
    (field) => {
      if (
        !partial ||
        Object.prototype.hasOwnProperty.call(
          input,
          field
        )
      ) {
        result[field] =
          String(
            input[field] ?? ""
          ).trim();
      }
    }
  );


  if (
    !partial ||
    Object.prototype.hasOwnProperty.call(
      input,
      "isDefault"
    )
  ) {
    result.isDefault =
      Boolean(
        input.isDefault
      );
  }


  if (result.phone) {
    result.phone = result.phone.replace(/[\s()+-]/g, "").replace(/^91(?=[6-9]\d{9}$)/, "");
  }
  if (result.label === "") result.label = "Home";

  return result;
}


// ======================================================
// VALIDATE ADDRESS
// ======================================================

function validateAddress(
  address
) {
  const errors = {};


  const text = (
    field
  ) =>
    String(
      address[field] ?? ""
    ).trim();


  if (
    text("fullName")
      .length < 2
  ) {
    errors.fullName =
      "Enter your full name.";
  }


  if (
    !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(
      text("email")
    )
  ) {
    errors.email =
      "Enter a valid email.";
  }


  if (
    !/^[6-9]\d{9}$/.test(
      text("phone")
    )
  ) {
    errors.phone =
      "Enter a valid 10-digit Indian mobile number.";
  }


  if (
    text("addressLine")
      .length < 5
  ) {
    errors.addressLine =
      "Enter your house number and street.";
  }


  if (
    !text("city")
  ) {
    errors.city =
      "Enter your city.";
  }


  if (
    !text("state")
  ) {
    errors.state =
      "Enter your state.";
  }


  if (
    !/^[1-9]\d{5}$/.test(
      text("pincode")
    )
  ) {
    errors.pincode =
      "Enter a valid 6-digit pincode.";
  }


  for (const field of ADDRESS_FIELDS) {
    const maximum = Address.schema.path(field).options.maxlength;
    if (maximum && text(field).length > maximum) {
      errors[field] = `Use no more than ${maximum} characters.`;
    }
    if (/[\x00-\x1f\x7f]/.test(text(field))) {
      errors[field] = "Remove unsupported characters.";
    }
  }

  return errors;
}


// ======================================================
// FRONTEND-SAFE ADDRESS
// ======================================================

function safeAddress(
  address
) {
  const value =
    typeof address.toObject ===
    "function"
      ? address.toObject()
      : address;


  return {
    id:
      String(
        value._id
      ),

    fullName:
      value.fullName,

    email:
      value.email,

    phone:
      value.phone,

    addressLine:
      value.addressLine,

    landmark:
      value.landmark || "",

    locality: value.locality || "",
    district: value.district || "",

    city:
      value.city,

    state:
      value.state,

    pincode:
      value.pincode,

    label:
      value.label || "Home",

    isDefault:
      Boolean(
        value.isDefault
      ),

    createdAt:
      value.createdAt,

    updatedAt:
      value.updatedAt,
  };
}


// ======================================================
// GET ALL ADDRESSES
// ======================================================

const getAddresses =
  async (
    req,
    res
  ) => {
    try {
      const addresses =
        await Address.find({
          user:
            req.user._id,
        }).sort({
          isDefault: -1,
          createdAt: -1,
        });


      return res
        .status(200)
        .json({
          success: true,

          count:
            addresses.length,

          addresses:
            addresses.map(
              safeAddress
            ),
        });

    } catch (error) {
      console.error(
        "Get addresses error:",
        error.name
      );


      return res
        .status(500)
        .json({
          success: false,

          message:
            "Unable to load addresses.",
        });
    }
  };


// ======================================================
// CREATE ADDRESS
// ======================================================

const createAddress =
  async (
    req,
    res
  ) => {
    try {
      const payload =
        cleanAddressInput(
          req.body
        );


      const errors =
        validateAddress(
          payload
        );


      if (
        Object.keys(errors)
          .length
      ) {
        return res
          .status(400)
          .json({
            success: false,

            message:
              Object.values(
                errors
              )[0],

            errors,
          });
      }


      const user = req.user._id;
      const key = addressKey(user, payload);
      let address = await matchingAddress(user, key);
      let created = false;
      if (!address) {
        const isDefault = payload.isDefault || !(await Address.exists({ user }));
        try {
          address = await Address.create({ ...payload, user, addressKey: key, isDefault });
          created = true;
        } catch (error) {
          if (error.code !== 11000) throw error;
          // A parallel checkout may already have saved this same address.
          address = await Address.findOne({ user, addressKey: key });
          if (!address) throw error;
        }
      }

      if (payload.isDefault && !address.isDefault) {
        address.isDefault = true;
        await address.save();
      }
      if (created || payload.isDefault) await clearOtherDefaults(user, address);

      return res.status(created ? 201 : 200).json({
        success: true,
        message: created ? "Address saved." : "Address already saved.",
        address: safeAddress(address),
      });

    } catch (error) {
      console.error(
        "Create address error:",
        error.name
      );


      if (
        error.name ===
        "ValidationError"
      ) {
        return res
          .status(400)
          .json({
            success: false,

            message:
              Object.values(
                error.errors
              )[0]?.message ||
              "Invalid address.",
          });
      }


      return res
        .status(500)
        .json({
          success: false,

          message:
            "Unable to save address.",
        });
    }
  };


// ======================================================
// UPDATE ADDRESS
// ======================================================

const updateAddress =
  async (
    req,
    res
  ) => {
    try {
      const address =
        await Address.findOne({
          _id:
            req.params.id,

          user:
            req.user._id,
        });


      if (!address) {
        return res
          .status(404)
          .json({
            success: false,

            message:
              "Address not found.",
          });
      }


      const wasDefault =
        Boolean(
          address.isDefault
        );


      const updates =
        cleanAddressInput(
          req.body,
          true
        );


      const candidate = {
        ...address.toObject(),

        ...updates,
      };


      const errors =
        validateAddress(
          candidate
        );


      if (
        Object.keys(errors)
          .length
      ) {
        return res
          .status(400)
          .json({
            success: false,

            message:
              Object.values(
                errors
              )[0],

            errors,
          });
      }


      const user = req.user._id;
      const key = addressKey(user, candidate);
      if (key !== addressKey(user, address)) {
        if (await matchingAddress(user, key, address._id)) return duplicateEdit(res);
        address.addressKey = key;
      }
      Object.assign(address, updates);
      await address.save();
      await clearOtherDefaults(user, address);

      // If customer unchecked their
      // current default, make sure
      // another default still exists.

      if (
        wasDefault &&
        !address.isDefault
      ) {
        const existingDefault =
          await Address.exists({
            user:
              req.user._id,

            isDefault:
              true,
          });


        if (
          !existingDefault
        ) {
          const fallback =
            await Address.findOne({
              user:
                req.user._id,

              _id: {
                $ne:
                  address._id,
              },
            }).sort({
              createdAt: 1,
            });


          if (fallback) {
            fallback.isDefault =
              true;

            await fallback.save();
          } else {
            address.isDefault =
              true;

            await address.save();
          }
        }
      }


      return res
        .status(200)
        .json({
          success: true,

          message:
            "Address updated.",

          address:
            safeAddress(
              address
            ),
        });

    } catch (error) {
      if (error.code === 11000) return duplicateEdit(res);
      if (error.name === "VersionError") {
        return res.status(409).json({
          success: false,
          message: "This address changed. Reload your saved addresses and try again.",
        });
      }

      console.error(
        "Update address error:",
        error.name
      );


      if (
        error.name ===
        "CastError"
      ) {
        return res
          .status(404)
          .json({
            success: false,

            message:
              "Address not found.",
          });
      }


      if (
        error.name ===
        "ValidationError"
      ) {
        return res
          .status(400)
          .json({
            success: false,

            message:
              Object.values(
                error.errors
              )[0]?.message ||
              "Invalid address.",
          });
      }


      return res
        .status(500)
        .json({
          success: false,

          message:
            "Unable to update address.",
        });
    }
  };


// ======================================================
// DELETE ADDRESS
// ======================================================

const deleteAddress =
  async (
    req,
    res
  ) => {
    try {
      const address =
        await Address.findOne({
          _id:
            req.params.id,

          user:
            req.user._id,
        });


      if (!address) {
        return res
          .status(404)
          .json({
            success: false,

            message:
              "Address not found.",
          });
      }


      const wasDefault =
        Boolean(
          address.isDefault
        );


      await address.deleteOne();


      // If default was removed,
      // promote another address.

      if (wasDefault) {
        const fallback =
          await Address.findOne({
            user:
              req.user._id,
          }).sort({
            createdAt: 1,
          });


        if (fallback) {
          fallback.isDefault =
            true;

          await fallback.save();
        }
      }


      return res
        .status(200)
        .json({
          success: true,

          message:
            "Address removed.",
        });

    } catch (error) {
      console.error(
        "Delete address error:",
        error.name
      );


      if (
        error.name ===
        "CastError"
      ) {
        return res
          .status(404)
          .json({
            success: false,

            message:
              "Address not found.",
          });
      }


      return res
        .status(500)
        .json({
          success: false,

          message:
            "Unable to remove address.",
        });
    }
  };


module.exports = {
  getAddresses,
  createAddress,
  updateAddress,
  deleteAddress,
};