// Generated from gym-store/src/utils/smartSearch.js by scripts/build-search-engine.mjs.
Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
//#region src/utils/productPricing.js
function number(value, fallback = 0) {
	const n = Number(value);
	return Number.isFinite(n) ? n : fallback;
}
function marketplaceVariantPrice(product, size, color) {
	if (!Array.isArray(product?.variantPrices) || !product.variantPrices.length) return null;
	size = size === void 0 ? product.selectedSize : size;
	color = color === void 0 ? product.selectedColor : color;
	const row = size === void 0 && color === void 0 ? [...product.variantPrices].sort((a, b) => a.customerUnitAmount - b.customerUnitAmount)[0] : product.variantPrices.find((r) => (r.size || null) === (size || null) && (r.color || null) === (color || null));
	return row && Number.isSafeInteger(row.customerUnitAmount) && row.customerUnitAmount > 0 ? row : null;
}
function getOriginalPrice(product, size, color) {
	const variant = marketplaceVariantPrice(product, size, color);
	if (variant) return (variant.mrpUnitAmount ?? variant.customerUnitAmount) / 100;
	return Math.max(0, Math.round(number(product?.price)));
}
function getDiscountPercentage(product, size, color) {
	const variant = marketplaceVariantPrice(product, size, color);
	if (variant) {
		const { mrpUnitAmount: mrp, customerUnitAmount: paid } = variant;
		if (!Number.isSafeInteger(mrp) || mrp <= paid) return 0;
		return Math.floor((mrp - paid) * 100 / mrp);
	}
	return Math.min(100, Math.max(0, number(product?.discount)));
}
function getDiscountedPrice(product, size, color) {
	const variant = marketplaceVariantPrice(product, size, color);
	if (variant) return variant.customerUnitAmount / 100;
	return Math.round(getOriginalPrice(product) * (1 - getDiscountPercentage(product) / 100));
}
//#endregion
//#region src/utils/cartUtils.js
function isObject(value) {
	return value != null && typeof value === "object" && !Array.isArray(value);
}
function own(object, key) {
	return Object.prototype.hasOwnProperty.call(object || {}, key);
}
function numeric(value) {
	if (!["number", "string"].includes(typeof value)) return null;
	if (typeof value === "string" && !value.trim()) return null;
	const parsed = Number(value);
	return Number.isFinite(parsed) ? parsed : null;
}
function count(value) {
	const parsed = numeric(value);
	if (parsed == null || parsed < 0) return 0;
	const result = Math.floor(parsed);
	return Number.isSafeInteger(result) ? result : 0;
}
function options(values) {
	return [...new Set((Array.isArray(values) ? values : []).filter((value) => ["string", "number"].includes(typeof value)).map(String).filter((value) => value.trim()))];
}
function option(value) {
	return value == null || value === "" ? null : String(value);
}
function hasVariants(product) {
	return isObject(product?.variants) && Object.keys(product.variants).length > 0;
}
function unavailable(product) {
	return !isObject(product) || product.isActive === false || product.stockStatus === "out-of-stock";
}
function validSelection(product, size, color) {
	const sizes = options(product?.sizes);
	const colors = options(product?.colors);
	const validSize = sizes.length ? sizes.includes(option(size)) : option(size) === null;
	const validColor = colors.length ? colors.includes(option(color)) : option(color) === null;
	return validSize && validColor;
}
function getVariantStock(product, selectedSize = null, selectedColor = null) {
	if (unavailable(product) || !validSelection(product, selectedSize, selectedColor)) return 0;
	const allowance = product.availabilityOptions?.find((v) => v.size === (option(selectedSize) || "") && v.color === (option(selectedColor) || ""));
	if (allowance) return allowance.available === true && allowance.remaining === 1 ? 1 : 0;
	if (!hasVariants(product)) {
		if (product.availabilityOptions?.length) return 0;
		return count(product.stock);
	}
	const sizes = options(product.sizes);
	const colors = options(product.colors);
	let group = product.variants;
	if (colors.length) {
		const colorKey = option(selectedColor);
		if (!own(group, colorKey)) return 0;
		group = group[colorKey];
	}
	if (sizes.length) {
		const sizeKey = option(selectedSize);
		if (!isObject(group) || !own(group, sizeKey)) return 0;
		return count(group[sizeKey]);
	}
	if (colors.length) {
		if (isObject(group)) return own(group, "default") ? count(group.default) : 0;
		return count(group);
	}
	return own(group, "default") ? count(group.default) : 0;
}
//#endregion
//#region src/utils/catalogueOffer.js
function catalogueOffer(product, matchingColors = product.colors?.length ? product.colors : [null], matchingSizes = product.sizes?.length ? product.sizes : [null], { minimum = 0, maximum = Infinity, ceiling = Infinity } = {}) {
	const eligible = product.isActive !== false && !product.catalogueOnly && product.purchaseEligible !== false && product.purchasable !== false && product.delivery?.available !== false;
	const withinBudget = (price) => price >= minimum && price <= maximum && price < ceiling;
	if (Array.isArray(product.variantPrices) && product.variantPrices.length) {
		let cheapest;
		let cheapestAvailable;
		for (const row of product.variantPrices) {
			if (!Number.isSafeInteger(row?.customerUnitAmount) || row.customerUnitAmount <= 0 || !withinBudget(row.customerUnitAmount / 100) || !matchingColors.includes(row.color || null) || !matchingSizes.includes(row.size || null)) continue;
			if (!cheapest || row.customerUnitAmount < cheapest.customerUnitAmount) cheapest = row;
			if ((!cheapestAvailable || row.customerUnitAmount < cheapestAvailable.customerUnitAmount) && getVariantStock(product, row.size, row.color) > 0) cheapestAvailable = row;
		}
		const row = cheapestAvailable || cheapest;
		if (!row) return null;
		return {
			price: row.customerUnitAmount / 100,
			available: eligible && Boolean(cheapestAvailable),
			color: row.color || null,
			size: row.size || null
		};
	}
	const price = product.price != null && product.price !== "" && Number.isFinite(Number(product.price)) ? getDiscountedPrice(product) : null;
	if (price !== null && !withinBudget(price)) return null;
	for (const color of matchingColors) for (const size of matchingSizes) if (getVariantStock(product, size, color) > 0) return {
		price,
		available: eligible && price > 0,
		color,
		size
	};
	return {
		price,
		available: false,
		color: matchingColors[0],
		size: matchingSizes[0]
	};
}
Object.freeze(["return", "exchange"]);
//#endregion
//#region src/utils/productInformation.js
function productText(value) {
	return typeof value === "string" ? value.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim() : "";
}
function optionLabels(product) {
	const size = productText(product?.optionLabels?.size);
	const color = productText(product?.optionLabels?.color);
	return {
		size: [
			"Size",
			"Pack size",
			"Capacity",
			"Weight",
			"Length",
			"Option"
		].includes(size) ? size : "Size",
		color: [
			"Colour",
			"Flavour",
			"Style",
			"Material",
			"Option"
		].includes(color) ? color : "Colour"
	};
}
//#endregion
//#region src/utils/smartSearch.js
/**
* Catalogue-aware, bounded on-device search for the public product list.
* No network request or private supplier fields are needed for suggestions.
* Alias terms only resolve when a matching published catalogue term exists.
*/
const SYNONYMS = Object.freeze({
	tshirt: [
		"tee",
		"tees",
		"shirt",
		"shirts",
		"tshirts",
		"teeshirt",
		"jersey",
		"trainingtop"
	],
	shoes: [
		"shoe",
		"footwear",
		"sneaker",
		"sneakers",
		"trainer",
		"trainers"
	],
	joggers: [
		"jogger",
		"trackpants",
		"trackpant",
		"workoutpants"
	],
	leggings: ["legging", "tights"],
	compression: ["compressions"],
	protein: ["proteins"],
	creatine: ["creatines"],
	dumbbell: [
		"dumbbells",
		"dumbell",
		"dumbells"
	],
	gloves: ["glove"],
	bag: [
		"bags",
		"duffel",
		"duffle",
		"backpack"
	],
	bottle: [
		"bottles",
		"flask",
		"flasks"
	],
	shaker: ["shakers"],
	resistance: ["resistant"],
	bands: ["band"],
	lifting: ["lift"],
	shorts: ["short"],
	supplements: ["supplement"],
	women: [
		"woman",
		"womens",
		"female"
	],
	men: [
		"man",
		"mens",
		"male"
	]
});
const TYPOS = Object.freeze({
	protien: "protein",
	protine: "protein",
	shooes: "shoes",
	compresion: "compression",
	creatin: "creatine",
	glovs: "gloves",
	joger: "joggers",
	jogers: "joggers",
	beg: "bag",
	resitance: "resistance",
	dumbel: "dumbbell"
});
const CANONICAL = new Map(Object.entries(SYNONYMS).flatMap(([head, variants]) => [head, ...variants].map((variant) => [variant, head])));
const STOP = /* @__PURE__ */ new Set([
	"a",
	"an",
	"and",
	"for",
	"from",
	"in",
	"my",
	"of",
	"the",
	"to",
	"with"
]);
const GENDERS = /* @__PURE__ */ new Set([
	"men",
	"women",
	"unisex"
]);
const INTENTS = Object.freeze({
	"protein for muscle": "protein",
	"shirt for gym": "tshirt",
	"weight lifting belt": "lifting belt",
	"hand protection gym": "gloves",
	"gym hand cover": "gloves",
	"workout pant": "joggers",
	"gym bottle": "bottle",
	"running footwear": "shoes",
	"workout equipment for home": "equipment"
});
function normalizeSearchText(value) {
	return String(value ?? "").normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/\b(men|women)['’]s\b/g, "$1s").replace(/[^a-z0-9]+/g, " ").replace(/\bt\s*shirts?\b/g, "tshirt").replace(/\bt\s+(s|sh|shi|shir)\b/g, "t$1").replace(/\s+/g, " ").trim();
}
function words(value) {
	return normalizeSearchText(value).split(" ").filter(Boolean);
}
function canonical(word) {
	return CANONICAL.get(word) || word;
}
function significant(value) {
	const tokens = words(value).slice(0, 10).filter((word) => !STOP.has(word));
	return tokens.length > 1 ? tokens.filter((word) => word !== "gym") : tokens;
}
function distance(a, b, maximum = 2) {
	if (a === b) return 0;
	if (Math.abs(a.length - b.length) > maximum) return maximum + 1;
	const matrix = Array.from({ length: a.length + 1 }, () => []);
	for (let i = 0; i <= a.length; i++) matrix[i][0] = i;
	for (let j = 0; j <= b.length; j++) matrix[0][j] = j;
	for (let i = 1; i <= a.length; i++) {
		let low = Infinity;
		for (let j = 1; j <= b.length; j++) {
			const cost = Number(a[i - 1] !== b[j - 1]);
			let best = Math.min(matrix[i - 1][j] + 1, matrix[i][j - 1] + 1, matrix[i - 1][j - 1] + cost);
			if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) best = Math.min(best, matrix[i - 2][j - 2] + 1);
			matrix[i][j] = best;
			low = Math.min(low, best);
		}
		if (low > maximum && i > b.length + maximum) return maximum + 1;
	}
	return matrix[a.length][b.length];
}
function field(value) {
	const normalized = normalizeSearchText(Array.isArray(value) ? value.join(" ") : value);
	return {
		normalized,
		tokens: new Set(words(normalized).map(canonical))
	};
}
function entry(product) {
	return {
		product,
		name: field(product.name),
		brand: field(product.brand),
		category: field(product.category),
		subcategory: field(product.subcategory),
		gender: field(product.gender),
		colors: field(product.colors),
		sizes: field(product.sizes),
		aliases: field(product.searchAliases),
		tags: field(product.tags),
		description: field(product.description)
	};
}
function createSearchIndex(products) {
	const entries = (Array.isArray(products) ? products : []).filter((product) => product && typeof product === "object" && !Array.isArray(product) && product.isActive !== false).map(entry);
	const vocabulary = /* @__PURE__ */ new Set();
	const colors = /* @__PURE__ */ new Set();
	const sizes = /* @__PURE__ */ new Set();
	for (const item of entries) {
		for (const key of [
			"name",
			"brand",
			"category",
			"subcategory",
			"aliases",
			"tags",
			"gender",
			"colors",
			"sizes"
		]) for (const token of item[key].tokens) vocabulary.add(token);
		const labels = optionLabels(item.product);
		if (labels.color === "Colour" && Array.isArray(item.product.colors)) for (const color of item.product.colors) colors.add(normalizeSearchText(color));
		if (labels.size === "Size" && Array.isArray(item.product.sizes)) for (const size of item.product.sizes) sizes.add(normalizeSearchText(size));
	}
	return {
		entries,
		vocabulary: [...vocabulary].slice(0, 1e4),
		vocabularySet: vocabulary,
		colors,
		sizes
	};
}
const catalogueIndexes = /* @__PURE__ */ new WeakMap();
function indexForCatalogue(products) {
	if (!Array.isArray(products)) return createSearchIndex([]);
	if (!catalogueIndexes.has(products)) catalogueIndexes.set(products, createSearchIndex(products));
	return catalogueIndexes.get(products);
}
function resolveTokens(index, query, strict) {
	const original = significant(INTENTS[normalizeSearchText(query)] || query);
	let changed = false;
	let ambiguous = false;
	const corrected = [];
	return {
		tokens: original.map((token) => {
			const equivalent = canonical(token);
			if (index.vocabularySet.has(equivalent)) {
				corrected.push(token);
				return equivalent;
			}
			if (strict || GENDERS.has(equivalent)) {
				corrected.push(token);
				return equivalent;
			}
			if (equivalent.length >= 2 && index.vocabulary.some((candidate) => candidate.startsWith(equivalent))) {
				corrected.push(token);
				return equivalent;
			}
			const known = TYPOS[token];
			if (known && index.vocabularySet.has(canonical(known))) {
				changed = true;
				corrected.push(known);
				return canonical(known);
			}
			const max = equivalent.length >= 6 ? 2 : equivalent.length >= 4 ? 1 : 0;
			if (!max) {
				corrected.push(token);
				return equivalent;
			}
			let closest = null;
			let best = max + 1;
			let ties = 0;
			for (const candidate of index.vocabulary) {
				if (Math.abs(candidate.length - equivalent.length) > max) continue;
				if (candidate[0] !== equivalent[0]) continue;
				const d = distance(equivalent, candidate, max);
				if (d < best) {
					best = d;
					closest = candidate;
					ties = 1;
				} else if (d === best) ties++;
			}
			if (closest && best <= max && ties === 1) {
				changed = true;
				corrected.push(closest);
				return closest;
			}
			if (ties > 1 && best <= max) ambiguous = true;
			corrected.push(token);
			return equivalent;
		}),
		changed,
		ambiguous,
		correctedQuery: changed ? corrected.join(" ") : ""
	};
}
function tokenScore(fieldData, token, weight, minimumPrefix = 2) {
	if (fieldData.tokens.has(token)) return weight;
	if (token.length >= minimumPrefix && !Object.hasOwn(SYNONYMS, token)) {
		for (const value of fieldData.tokens) if (value.startsWith(token)) return Math.floor(weight * .65);
	}
	return 0;
}
function score(item, terms, queryText, originalQuery, index) {
	if (!terms.length) return 1;
	let total = 0;
	for (const token of terms) {
		let attribute;
		if (GENDERS.has(token)) attribute = item.gender;
		else if (index.colors.has(token)) attribute = item.colors;
		else if (index.sizes.has(token)) attribute = item.sizes;
		if (attribute?.tokens.size && !attribute.tokens.has(token)) return 0;
		const descriptionMatch = !attribute && !Object.hasOwn(SYNONYMS, token) ? tokenScore(item.description, token, 12) : 0;
		const minimumPrefix = !attribute && token === terms.at(-1) ? 1 : 2;
		const best = Math.max(tokenScore(item.name, token, 140, minimumPrefix), tokenScore(item.brand, token, 110, minimumPrefix), tokenScore(item.category, token, 105, minimumPrefix), tokenScore(item.subcategory, token, 95), tokenScore(item.aliases, token, 90), tokenScore(item.tags, token, 65), tokenScore(item.gender, token, 118), tokenScore(item.colors, token, 118), tokenScore(item.sizes, token, 118), descriptionMatch);
		if (!best) return 0;
		total += best;
	}
	if (item.name.normalized === originalQuery) total += 3e3;
	else if (item.name.normalized === queryText) total += 1500;
	else if (item.name.normalized.includes(queryText)) total += 260;
	if (item.brand.normalized === queryText || item.category.normalized === queryText) total += 450;
	return total;
}
function matchingOptions(options, terms, query) {
	if (!Array.isArray(options) || !options.length) return [null];
	const fullMatches = options.filter((option) => {
		const name = normalizeSearchText(option);
		return name.includes(" ") && (" " + query + " ").includes(" " + name + " ");
	});
	return fullMatches.length ? fullMatches : options.filter((option) => terms.every((term) => words(option).includes(term)));
}
function matchingOffer(product, colors = [], sizes = [], query = "", constraints = {}) {
	const allowed = (value, choices) => !choices?.length || choices.includes(normalizeSearchText(value));
	const matchingColors = matchingOptions(product.colors, colors, query).filter((value) => allowed(value, constraints.colors));
	const matchingSizes = matchingOptions(product.sizes, sizes, query).filter((value) => allowed(value, constraints.sizes));
	if (!matchingColors.length || !matchingSizes.length) return null;
	return catalogueOffer(product, matchingColors, matchingSizes, constraints);
}
function searchCatalogue(productsOrIndex, query, { strict = false, limit = Infinity, constraints } = {}) {
	const index = Array.isArray(productsOrIndex) ? createSearchIndex(productsOrIndex) : productsOrIndex;
	const raw = String(query ?? "").slice(0, 120).trim();
	const budget = raw.match(/\b(?:under|below|less than)\s*(?:₹|rs\.?|inr)?\s*(\d[\d,]*(?:\.\d{1,2})?)(?![\d.])\b/i);
	const ceiling = budget ? Number(budget[1].replaceAll(",", "")) : Infinity;
	const withoutBudget = budget ? raw.replace(budget[0], " ").replace(/\s+/g, " ").trim() : raw;
	const clean = normalizeSearchText(withoutBudget);
	const resolved = resolveTokens(index, clean.replace(/\bsize\s+([\da-z]+)\b/g, (phrase, value) => index.sizes.has(value) ? value : phrase), strict);
	if (!budget && !resolved.tokens.length) return {
		matches: [],
		products: [],
		correctedQuery: "",
		ambiguous: false,
		categories: [],
		brands: [],
		related: [],
		suggestedQueries: [],
		broaderQuery: ""
	};
	const queryText = resolved.tokens.join(" ");
	const colors = resolved.tokens.filter((term) => index.colors.has(term));
	const sizes = resolved.tokens.filter((term) => index.sizes.has(term));
	const textMatches = index.entries.map((item) => ({
		product: item.product,
		score: score(item, resolved.tokens, queryText, clean, index)
	})).filter((item) => item.score > 0);
	const relevant = [];
	for (const match of textMatches) {
		const offer = matchingOffer(match.product, colors, sizes, clean, constraints);
		if (offer && (!constraints?.available || offer.available) && (!budget || offer.price != null && offer.price < ceiling)) relevant.push({
			...match,
			...offer
		});
	}
	relevant.sort((a, b) => b.score - a.score || Number(b.available) - Number(a.available));
	const counts = (property) => {
		const tally = /* @__PURE__ */ new Map();
		for (const { product } of relevant) {
			const value = String(product[property] ?? "").trim();
			if (value) tally.set(value, (tally.get(value) || 0) + 1);
		}
		return [...tally].sort((a, b) => b[1] - a[1]).slice(0, 4).map(([label]) => label);
	};
	const subjectTerms = resolved.tokens.filter((token) => !GENDERS.has(token) && !index.colors.has(token) && !index.sizes.has(token));
	const related = relevant.length ? [] : index.entries.map((item) => {
		const tokens = subjectTerms.filter((token) => [
			"name",
			"category",
			"subcategory",
			"tags",
			"aliases"
		].some((key) => tokenScore(item[key], token, 1) > 0));
		return {
			product: item.product,
			count: tokens.length
		};
	}).filter((item) => item.count > 0).sort((a, b) => b.count - a.count).slice(0, 5).map((item) => item.product.category).filter((value, i, all) => value && all.indexOf(value) === i);
	const matches = relevant.slice(0, limit);
	const suggestedQueries = /* @__PURE__ */ new Set();
	if (clean) for (const { product } of matches.slice(0, 4)) for (const phrase of [
		product.subcategory,
		...Array.isArray(product.searchAliases) ? product.searchAliases : [],
		product.name
	]) {
		const normalized = normalizeSearchText(phrase);
		if (normalized !== clean && normalized.startsWith(clean)) suggestedQueries.add(budget ? phrase + " " + budget[0] : phrase);
	}
	return {
		matches,
		products: matches.map((item) => item.product),
		correctedQuery: resolved.changed && relevant.length ? [resolved.correctedQuery, budget?.[0]].filter(Boolean).join(" ") : "",
		ambiguous: resolved.ambiguous,
		suggestedQueries: [...suggestedQueries].slice(0, 2),
		broaderQuery: !relevant.length && textMatches.length && budget ? withoutBudget : "",
		categories: counts("category"),
		brands: counts("brand"),
		related
	};
}
//#endregion
exports.createSearchIndex = createSearchIndex;
exports.indexForCatalogue = indexForCatalogue;
exports.matchingOffer = matchingOffer;
exports.normalizeSearchText = normalizeSearchText;
exports.searchCatalogue = searchCatalogue;
