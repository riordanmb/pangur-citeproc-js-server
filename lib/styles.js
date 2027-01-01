/*
    ***** BEGIN LICENSE BLOCK *****
    
    This file is part of citeproc-js-server.
    
    Copyright © 2018 Corporation for Digital Scholarship
                     Vienna, Virginia, USA
                     https://www.zotero.org
    
    This program is free software: you can redistribute it and/or modify
    it under the terms of the GNU Affero General Public License as published by
    the Free Software Foundation, either version 3 of the License, or
    (at your option) any later version.
    
    This program is distributed in the hope that it will be useful,
    but WITHOUT ANY WARRANTY; without even the implied warranty of
    MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
    GNU Affero General Public License for more details.
    
    You should have received a copy of the GNU Affero General Public License
    along with this program.  If not, see <http://www.gnu.org/licenses/>.
    
    ***** END LICENSE BLOCK *****
*/
/*
  cslFetcher object members:
    - cslPath - path to the CSL directory; from the config; defaults to './csl'
    - cslDir  - object representing the directory
    - cslShortNames - hash whose keys are the base part of the filenames of the
      .csl files in the CSL directory.  Values are the boolean `true`.
    - cslDependentDir - object representing the dependent subdirectory of the CSL 
      directory.
    - cslDependentShortNames - hash of the base names of the dependent style files.
      Unlike cslShortNames, the values here are either:
        - `true` - dependency not yet resolved
        - a string - the name of the style that this one depends on
*/

'use strict';

//TODO: we could promisify the fs callbacks, but they're not ridiculous right now
var fs = require('fs');
var http = require('http');
var https = require('https');
var url = require('url');
var jsdom = require('jsdom');
const { JSDOM } = jsdom;
var log = require('npmlog');
var path = require('path');
const CachePolicy = require('http-cache-semantics');

//a style is asked for by its short name, or by its address on zotero.org
const SHORT_NAME = /^[A-Za-z0-9_-]+$/;
const STYLE_HOSTS = ['www.zotero.org', 'zotero.org'];

//fetched styles, oldest use first (a Map keeps insertion order)
const CACHE_ENTRIES = 200;
const cache = new Map();
//the largest style in the repository is about 250 KB
const MAX_STYLE_BYTES = 2 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 10000;
/**
 * CslLoader constructor. Runs scanStyles synchronously on instantiation.
 * @param {Object} config config object. Should have at least 'cslPath' if not
 */
exports.CslLoader = function(config, parser){
    let cslLoader = this;
    log.verbose("CslLoader", "initializing");
    
    //use passed config or fall back on prototype default
    if(config){
        cslLoader.config = config;
        cslLoader.config.parser = parser;
    }
    
    cslLoader._cache = {};
    cslLoader.cslDir = null;
    cslLoader.cslDependentDir = null;
    cslLoader.cslShortNames = {};
    cslLoader.cslDependentShortNames = {};

    cslLoader.scanStyles();
};

exports.CslLoader.prototype.config = {
    "cslPath" : "./csl",
    "renamedStylesPath": "./csl/renamedStyles.json",
    "cslDependentPath": "./csl/dependent"
};

/**
 * Scan the configured cslPath for independent, dependent, and renamed styles and populate our maps for lookups. This process is done synchronously.
 * @return {null} No return value
 */
exports.CslLoader.prototype.scanStyles = function(){
    let cslLoader = this;
    log.verbose("CslLoader", "scanStyles");
    
    cslLoader.cslDir = fs.readdirSync(cslLoader.config.cslPath);
    cslLoader.cslDependentDir = fs.readdirSync(cslLoader.config.cslDependentPath);
    cslLoader.cslShortNames = {};
    cslLoader.cslDependentShortNames = {};
    
    let i;
    let shortName;
    //map short names that we have independent styles for
    let extension = ".csl";
    for(i = 0; i < cslLoader.cslDir.length; i++){
        shortName = path.basename(cslLoader.cslDir[i], extension);
        cslLoader.cslShortNames[shortName] = true;
    }
    
    //map short names that we have dependent styles for
    for(i = 0; i < cslLoader.cslDependentDir.length; i++){
        shortName = cslLoader.cslDependentDir[i].slice(0, -4);
        cslLoader.cslDependentShortNames[shortName] = true;
    }
    
    cslLoader.renamedMap = JSON.parse(fs.readFileSync(cslLoader.config.renamedStylesPath, 'utf8'));
};

//scan styles should currently clobber any old data we want to discard,
//but keep this as a separate function in case that changes
exports.CslLoader.prototype.rescanStyles = function(){
    let cslLoader = this;
    cslLoader.scanStyles();
};

exports.CslLoader.prototype.getCslXml = function(styleName){
    log.verbose("CslLoader.getCslXml");
    let cslLoader = this;
    
    return cslLoader.resolveStyle(styleName)
    .then(cslLoader.fetchIndependentStyle)
};

exports.CslLoader.prototype.getCachedStyle = function(url){
    let cslLoader = this;
    log.verbose("CslLoader", "getCachedStyle");
    
    if(cslLoader._cache.hasOwnProperty(url)){
        log.verbose("CslLoader", "cached style found");
        return cslLoader._cache[url];
    }
    log.verbose("CslLoader", "style cache miss");
    return false;
};

/**
 * Parse/Normalize a style with the important result being that the 'shortName'
 * (style without url prefix components) is in the returned object.
 * @param  {string} style string to parse/normalize
 * @return {Object} parsed url object identifying host, domain, etc + shortName
 * property identifying the style
 */
exports.CslLoader.prototype.normalizeStyleIdentifier = function(style){
    let cslLoader = this;
    log.verbose("CslLoader", "processStyleIdentifier");
    
    let urlObj = url.parse(style);
    log.verbose("urlObj ", urlObj);
    if(!urlObj.host){
        log.verbose("CslLoader", "short name only");
        //short name, treat as a zotero.org/styles url
        let newStyleUrl = 'http://www.zotero.org/styles/' + style;
        urlObj = url.parse(newStyleUrl);
        urlObj.shortName = style;
    }
    else if(urlObj.host == 'www.zotero.org'){
        log.verbose("CslLoader", "www.zotero.org host", 5);
        if(typeof urlObj.pathname == 'string'){
            urlObj.shortName = urlObj.pathname.substr(8);
        }
    }
    else{
        log.verbose("CslLoader", "default");
        if(typeof urlObj.pathname == 'string'){
            urlObj.shortName = urlObj.pathname.substr(8);
        }
    }
    return urlObj;
};

/**
 * Normalize a style that came from outside, or return false if it is not a
 * short name or a style's address on zotero.org. The server fetches what this
 * lets through, so no other address may pass.
 * @param  {string} style style identifier
 * @return {Object|boolean} normalized style url object, rebuilt from the short
 * name alone, or false
 */
exports.CslLoader.prototype.checkedStyle = function(style){
    let cslLoader = this;
    if(typeof style != 'string'){
        return false;
    }
    let shortName = style;
    if(!SHORT_NAME.test(style)){
        let urlObj = url.parse(style);
        if((urlObj.protocol != 'http:' && urlObj.protocol != 'https:') ||
                STYLE_HOSTS.indexOf(urlObj.host) == -1 ||
                !urlObj.pathname || !urlObj.pathname.startsWith('/styles/')){
            return false;
        }
        shortName = urlObj.pathname.substr(8);
        if(!SHORT_NAME.test(shortName)){
            return false;
        }
    }
    return cslLoader.normalizeStyleIdentifier(shortName);
};

/**
 * Resolve a style url or shortName into a normalized style urlObj for an
 * independent style we have, or reject if we can't find it.
 * @param  {string} styleName url or short name for requested style
 * @return {Promise} Promise resolved with a normalized style identifier
 */
exports.CslLoader.prototype.resolveStyle = function(styleName){
    let cslLoader = this;
    log.verbose("CslLoader", "resolveStyle");
    
    return new Promise(function(resolve, reject){
        if(!styleName){
            log.error("CslLoader.resolveStyle", "styleName not specified");
            reject(new Error("shortName not specified"));
            return;
        }
        
        let normalized = cslLoader.checkedStyle(styleName);
        if(!normalized){
            reject({statusCode:404, message:"style not found"});
            return;
        }
        let shortName = normalized.shortName;
        
        //check if independent style we have
        if(cslLoader.cslShortNames[shortName] === true){
            log.verbose("CslLoader.resolveStyle", 'known independent style');
            resolve(normalized);
        }
        //dependent style we have and have resolved previously
        else if(typeof cslLoader.cslDependentShortNames[shortName] == "string"){
            log.info("CslLoader.resolveStyle", 'known, previously resolved dependent style');
            let parentStyle = cslLoader.cslDependentShortNames[shortName];
            resolve(cslLoader.normalizeStyleIdentifier(parentStyle));
        }
        //check if dependent style we have, but unresolved
        else if(cslLoader.cslDependentShortNames[shortName] === true){
            log.verbose("CslLoader.resolveStyle", 'known, but unresolved dependent style');
            let filename = path.join(cslLoader.config.cslDependentPath, shortName + '.csl');
            log.verbose("CslLoader.resolveStyle", "dependent filename: " + filename);
            fs.readFile(filename, 'utf8', function(err, data){
                if(err){
                    reject(err);
                }
                log.verbose("CslLoader.resolveStyle", "read dependent file: " + filename);
                let dependentcsl = data;
                let parentStyle = cslLoader.readDependent(dependentcsl);
                log.verbose("CslLoader.resolveStyle", parentStyle);
                if(parentStyle === false){
                    log.error("CslLoader.resolveStyle", "Error resolving dependent style");
                    reject(new Error("Error resolving dependent style"));
                }
                cslLoader.cslDependentShortNames[shortName] = parentStyle;
                log.verbose("CslLoader.resolveStyle", "parent style: " + parentStyle);
                resolve(cslLoader.normalizeStyleIdentifier(parentStyle));
            });
        }
        //check if renamed style
        else if(cslLoader.renamedMap.hasOwnProperty(shortName)){
            log.verbose("CslLoader.resolveStyle", "found renamed style");
            let newStyleName = cslLoader.renamedMap[shortName];
            resolve(cslLoader.resolveStyle(newStyleName));
        }
        else{
            log.verbose("CslLoader.resolveStyle", "No matching style found locally");
            //pass the normalized short-name object through: fetchIndependentStyle
            //resolves it against the public styles repository on demand (with
            //dependent-parent handling), so no local copy of the repo is needed
            resolve(normalized);
        }
    });
};

/**
 * URL of a style in the public CSL styles repository. Used to resolve styles
 * not present locally: they are fetched per short name on demand and held in
 * the HTTP cache — no local copy of the repository is needed.
 * @param  {string} shortName style short name (e.g. 'apa')
 * @param  {boolean} dependent whether to address the dependent-styles directory
 * @return {string} absolute URL of the style's raw CSL XML
 */
exports.CslLoader.prototype.remoteStyleUrl = function(shortName, dependent){
    let base = this.config.remoteStylesBase ||
        'https://raw.githubusercontent.com/citation-style-language/styles/master/';
    return base + (dependent ? 'dependent/' : '') + shortName + '.csl';
};

/**
 * Fetch a URL with the shared HTTP cache (http-cache-semantics).
 * @param  {string} href absolute URL
 * @return {Promise} resolves with the response body as a string
 */
exports.CslLoader.prototype.fetchUrl = function(href){
    let cslLoader = this;
    return new Promise(function(resolve, reject){
        let urlObj = url.parse(href);
        let httpGetter = urlObj.protocol == 'https:' ? https : http;
        urlObj.method = 'GET';
        urlObj.headers = {
            'User-Agent': cslLoader.config.userAgent
        };
        const requestHeaders = {
            'user-agent': cslLoader.config.userAgent,
            'host': urlObj.host || ""
        };
        let cached = cache.get(href);
        if (cached) {
            //take it out, and put it back as the newest if it still serves
            cache.delete(href);
            if (cached.policy.satisfiesWithoutRevalidation({ headers: requestHeaders })) {
                cache.set(href, cached);
                log.info("Using cached copy of " + href);
                resolve(cached.body);
                return;
            }
        }
        log.info("Fetching " + href);
        let chunks = [];
        let bytes = 0;
        let req = httpGetter.request(urlObj, function(response){
            if(response.statusCode != 200){
                clearTimeout(timer);
                reject({statusCode: response.statusCode,
                        message: 'Error fetching CSL (' + response.statusCode + ')'});
                req.destroy();
                return;
            }
            response.on('data', function(chunk){
                bytes += chunk.length;
                if(bytes > MAX_STYLE_BYTES){
                    fail(502, 'Style is too large');
                    return;
                }
                chunks.push(chunk);
            });
            response.on('aborted', function(){ fail(502, 'Style was cut short'); });
            response.on('end', function(){
                if(!response.complete){
                    fail(502, 'Style was cut short');
                    return;
                }
                clearTimeout(timer);
                let body = Buffer.concat(chunks).toString('utf8');
                response.req.headers = response.req.getHeaders();
                let policy = new CachePolicy(response.req, response);
                if (policy.storable()) {
                    cache.set(href, { policy: policy, body: body });
                    while (cache.size > CACHE_ENTRIES) {
                        cache.delete(cache.keys().next().value);
                    }
                }
                resolve(body);
            });
        });
        let fail = function(statusCode, message){
            clearTimeout(timer);
            reject({statusCode: statusCode, message: message});
            req.destroy();
        };
        //for the whole fetch, so a slow trickle cannot hold it open
        let timer = setTimeout(function(){ fail(504, 'Style took too long to fetch'); },
            FETCH_TIMEOUT_MS);
        req.on('error', function(e){ fail(502, 'Error fetching CSL: ' + e.message); });
        req.end();
    });
};

/**
 * Fetch a style from the public styles repository by short name, resolving
 * dependent styles (journal styles that point at an independent parent) to
 * their parent's XML.
 * @param  {string} shortName style short name
 * @return {Promise} resolves with independent style XML ready for citeproc
 */
exports.CslLoader.prototype.fetchRemoteStyle = function(shortName){
    let cslLoader = this;
    return cslLoader.fetchUrl(cslLoader.remoteStyleUrl(shortName))
    .then(function(xml){
        return cslLoader.resolveFetchedStyle(xml);
    })
    .catch(function(err){
        if(err && err.statusCode == 404){
            //journal styles live in the repository's dependent directory
            return cslLoader.fetchUrl(cslLoader.remoteStyleUrl(shortName, true))
                .then(function(xml){ return cslLoader.resolveFetchedStyle(xml); })
                .catch(function(depErr){
                    if(depErr && depErr.statusCode){
                        throw {statusCode: 404,
                               message: "style not found in the styles repository"};
                    }
                    throw depErr;
                });
        }
        throw err;
    });
};

/**
 * Given fetched style XML, return it if independent, or fetch and return its
 * independent parent if it is a dependent style.
 */
exports.CslLoader.prototype.resolveFetchedStyle = function(xml){
    let cslLoader = this;
    let parent = cslLoader.readDependent(xml);
    if(parent === false){
        return xml;
    }
    let parentStyle = cslLoader.checkedStyle(parent);
    if(!parentStyle){
        throw {statusCode: 404, message: "parent style not found"};
    }
    return cslLoader.fetchUrl(cslLoader.remoteStyleUrl(parentStyle.shortName));
};

/**
 * Take a url object, likely returned from resolveStyle, and fetch the xml for an
 * independent CSL style we have locally.
 * @param  {[type]} styleUrlObj [description]
 * @return {[type]}             [description]
 */
exports.CslLoader.prototype.fetchIndependentStyle = function(styleUrlObj){
    let cslLoader = this;
    log.verbose("CslLoader", "fetchIndependentStyle");
    return new Promise(function(resolve, reject){
        if(styleUrlObj.host == 'www.zotero.org'){
            log.verbose("CslLoader.fetchIndependentStyle", "using zotero.org style: " + styleUrlObj.shortName);
            //check if independent style from zotero repo
            if(cslLoader.cslShortNames[styleUrlObj.shortName] === true){
                log.verbose("CslLoader.fetchIndependentStyle", 'loading independent style from file');
                let filename = path.join(cslLoader.config.cslPath, styleUrlObj.shortName + '.csl');

                log.verbose("CslLoader.fetchIndependentStyle", filename);
                fs.readFile(filename, 'utf8', function(err, data){
                    if(err){
                        log.error("CslLoader.fetchIndependentStyle", 'error loading style from file');
                        reject(err);
                    }
                    log.verbose("CslLoader.fetchIndependentStyle", 'loaded style from file');
                    resolve(data);
                });
            }
            //check if dependent file from zotero repo
            else if(typeof cslLoader.cslDependentShortNames[styleUrlObj.shortName] != 'undefined'){
                log.verbose("found cslDependent short name");
                if(typeof cslLoader.cslDependentShortNames[styleUrlObj.shortName] == "string"){
                    log.error("CslLoader.fetchIndependentStyle", "dependent style passed to fetchIndependentStyle, should have already been resolved");
                    reject(new Error("dependent style passed to fetchIndependentStyle, should have already been resolved"));
                }
                else{
                    log.verbose("CslLoader.fetchIndependentStyle");
                }
            }
            else{
                //not local: fetch from the public styles repository on demand
                log.info("CslLoader.fetchIndependentStyle",
                         "not local — fetching from the styles repository: " + styleUrlObj.shortName);
                cslLoader.fetchRemoteStyle(styleUrlObj.shortName).then(resolve, reject);
            }
        }
        else{
            //resolveStyle lets only zotero.org styles through; never fetch another address
            reject({statusCode:404, message:"style not found"});
        }
    });
};

/**
 * Take the xml of a dependent CSL style and return the independent parent href
 * @param  {string} xml xml of dependent CSL style as a string
 * @return {string}     value of link element with rel=independent-parent
 */
exports.CslLoader.prototype.readDependent = function(xml){
    log.verbose("CslLoader.readDependent", "begin");
    //clean up xml so it parses properly
    //style nodes are not parsed into DOM trees as real nodes, so replace it with 'cslstyle' node instead
    xml = xml.replace(/\s*<\?[^>]*\?>\s*\n*/g, "");
    xml = xml.replace(/<style\s/, "<cslstyle ").replace("</style", "</cslstyle");
    xml = xml.trim();
    
    let { document } = (new JSDOM(xml, { contentType: 'text/xml' })).window;
    let linkEls = document.getElementsByTagName('link');
    for(let i = 0; i < linkEls.length; i++){
        log.verbose("CslLoader.readDependent", "rel: " + linkEls[i].getAttribute("rel"));
        if(linkEls[i].getAttribute("rel") == "independent-parent"){
            log.verbose("CslLoader.readDependent", "independent-parent found: " + linkEls[i].getAttribute("href"));
            return linkEls[i].getAttribute("href");
        }
    }
    return false;
};
