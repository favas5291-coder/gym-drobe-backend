"use strict";
const dns = require("node:dns").promises;
const https = require("node:https");
const http = require("node:http");
const ipaddr = require("ipaddr.js");

// Only anonymous HTTPS catalogue reads share sockets. Do the public-address
// lookup on every request, even for a warm socket, and never reuse a socket
// for a different approved IP, origin, or TLS context.
class CatalogueAgent extends https.Agent {
  getName(options) {
    return super.getName(options) + ":" + options.catalogueAddress;
  }
}
const catalogueAgent = new CatalogueAgent({
  keepAlive: true, maxFreeSockets: 1, maxSockets: 3, maxTotalSockets: 16,
  timeout: 8000, maxCachedSessions: 16,
});

function publicAddress(address) {
  const ip = ipaddr.parse(address);
  return ip.kind() === "ipv4" && ip.range() === "unicast" &&
    !["192.0.0.0/24","192.88.99.0/24","198.18.0.0/15","192.0.2.0/24","198.51.100.0/24","203.0.113.0/24"].some(cidr => ip.match(ipaddr.parseCIDR(cidr)));
}

async function readPublic(input, image = false, policy = {}) {
  const types = policy.types || (image ? ["image/jpeg", "image/png", "image/webp"] : ["text/html", "application/xhtml+xml"]);
  const maxBytes = policy.maxBytes || (image ? 524288 : 1500000);
  const signal = AbortSignal.timeout(8000);
  let url = new URL(input);
  for (let redirects = 0; redirects <= 3; redirects++) {
    if (policy.origin && (url.protocol !== "https:" || url.origin !== policy.origin)) throw Error("Source changed origin.");
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.port || url.href.length > 2048)
      throw Error("Enter a public product URL.");
    const records = await Promise.race([dns.lookup(url.hostname, {all:true, family:4}), new Promise((_,reject) =>
      signal.addEventListener("abort", () => reject(Error("Source timed out.")), {once:true}))]);
    signal.throwIfAborted();
    if (!records.length || !records.every(r => publicAddress(r.address))) throw Error("Source unavailable.");
    const reuse = policy.publicCatalogue === true && policy.origin === url.origin &&
      url.protocol === "https:" && !policy.authorization && !policy.payload && !policy.headOnly;
    const conditional = policy.etag && (!policy.publicCatalogue || !redirects);
    const response = await new Promise((resolve,reject) => {
      const transport = url.protocol === "https:" ? https : http;
      const request=transport.request(url, {method:policy.headOnly?"HEAD":policy.payload?(policy.method||"PUT"):"GET",signal,
        agent: reuse ? catalogueAgent : false, catalogueAddress: records[0].address,
        family:4, headers:{Accept:types.join(","),...(policy.origin?{"User-Agent":"GymDrobePartnerImporter/1.0"}:{}),...(policy.payload?{"Content-Type":"application/json","Content-Length":Buffer.byteLength(policy.payload)}:{}),...(conditional?{"If-None-Match":policy.etag}:{}),...(policy.authorization ? {[policy.authHeader||"Authorization"]:policy.authorization} : {}),"Accept-Encoding":"identity"},
        lookup:(_host,opts,cb)=>opts.all?cb(null,[records[0]]):cb(null,records[0].address,4)}, resolve).on("error",reject);
      request.end(policy.payload);
    });
    if ([301,302,303,307,308].includes(response.statusCode)) {
      response.destroy();
      if(policy.payload)throw Error("Supplier reservation redirects are not supported.");
      url = new URL(response.headers.location, url);
      if (policy.beforeRedirect) await policy.beforeRedirect(url.href);
      continue;
    }
    const cacheable = !response.headers["set-cookie"] &&
      !/no-store|private/i.test(response.headers["cache-control"] || "") &&
      !response.headers.vary?.includes("*");
    if (response.statusCode===304 && conditional) {
      response.resume();
      const confirmed = policy.publicCatalogue && response.headers.etag != null
        ? response.headers.etag : policy.etag;
      return {notModified:true,etag:confirmed,url:url.href,...(policy.publicCatalogue && { cacheable })};
    }
    if (response.statusCode===429 || response.statusCode===503) {
      const value=String(response.headers["retry-after"]||"");
      const delay=/^\d+$/.test(value)?Number(value)*1000:Date.parse(value)-Date.now();
      response.destroy();throw Object.assign(Error("Partner temporarily rate-limited or unavailable."),{httpStatus:response.statusCode,retryAfterMs:Number.isFinite(delay)?Math.max(0,delay):0});
    }
    const type = String(response.headers["content-type"]||"").split(";")[0].trim().toLowerCase();
    if(response.statusCode!==200 || !types.includes(type)){
      response.destroy();throw Object.assign(Error("Unsupported source."),{httpStatus:response.statusCode,html:type==='text/html'||type==='application/xhtml+xml'});
    }
    if(policy.headOnly){response.destroy();return {type,url:url.href};}
    const chunks=[];let bytes=0;
    for await(const part of response){bytes+=part.length;if(bytes>maxBytes){response.destroy();throw Error("Source exceeds the download limit.");}chunks.push(part);}
    return {buffer:Buffer.concat(chunks),type,url:url.href,etag:policy.publicCatalogue && !cacheable ? undefined : response.headers.etag,link:response.headers.link,total:response.headers["x-wp-total"]};
  }
  throw Error("Too many redirects.");
}

function suggestions(html, base) {
  const nodes=[];
  for(const match of html.matchAll(/<script\b[^>]*type\s*=\s*["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script\s*>/gi)){
    try{const parsed=JSON.parse(match[1]);for(const item of [].concat(parsed))if(item)nodes.push(...[].concat(item["@graph"]||item));}catch{}
  }
  const product=nodes.find(n=>[].concat(n?.["@type"]).includes("Product"))||{};
  const offers=[].concat(product.offers||[]).filter(Boolean);
  const values=offers.flatMap(o=>[o.price,o.lowPrice,o.highPrice]).filter(p=>p!=null && p!=="" && Number.isFinite(Number(p)) && Number(p)>=0).map(Number);
  const currencies=[...new Set(offers.map(o=>String(o.priceCurrency||"").toUpperCase()))];
  const images=[];
  for(const item of [].concat(product.image||[])){try{const url=new URL(typeof item==="string"?item:item.url||item.contentUrl,base);if(["https:","http:"].includes(url.protocol)&&!url.username&&!url.password)images.push(url.href);}catch{}}
  const str=x=>typeof x==="string"?x.trim().slice(0,200):"";
  const ref=offers.length===1?require("./partner/offers").structuredList(offers[0]):null;
  return {...(ref&&require("./partner/offers").active(offers[0],{saleEnd:offers[0].priceValidUntil??offers[0].validThrough,saleStart:offers[0].validFrom})?{regularPrice:ref,saleEnd:offers[0].priceValidUntil??offers[0].validThrough}:{}), name:str(product.name),category:str(product.category),images:[...new Set(images)].slice(0,12),currency:currencies.length===1?currencies[0]:"",low:values.length?Math.min(...values):null,high:values.length?Math.max(...values):null};
}
module.exports={readPublic,publicAddress,suggestions};
