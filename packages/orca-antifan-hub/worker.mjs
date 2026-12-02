import { createRequire as __antifanCreateRequire } from "node:module"; const require = __antifanCreateRequire(import.meta.url);
var __create = Object.create;
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __getProtoOf = Object.getPrototypeOf;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __require = /* @__PURE__ */ ((x) => typeof require !== "undefined" ? require : typeof Proxy !== "undefined" ? new Proxy(x, {
  get: (a, b) => (typeof require !== "undefined" ? require : a)[b]
}) : x)(function(x) {
  if (typeof require !== "undefined") return require.apply(this, arguments);
  throw Error('Dynamic require of "' + x + '" is not supported');
});
var __commonJS = (cb, mod) => function __require2() {
  try {
    return mod || (0, cb[__getOwnPropNames(cb)[0]])((mod = { exports: {} }).exports, mod), mod.exports;
  } catch (e) {
    throw mod = 0, e;
  }
};
var __copyProps = (to, from, except, desc) => {
  if (from && typeof from === "object" || typeof from === "function") {
    for (let key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(to, key) && key !== except)
        __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
  }
  return to;
};
var __toESM = (mod, isNodeMode, target) => (target = mod != null ? __create(__getProtoOf(mod)) : {}, __copyProps(
  // If the importer is in node compatibility mode or this is not an ESM
  // file that has been converted to a CommonJS file using a Babel-
  // compatible transform (i.e. "__esModule" has not been set), then set
  // "default" to the CommonJS "module.exports" for node compatibility.
  isNodeMode || !mod || !mod.__esModule ? __defProp(target, "default", { value: mod, enumerable: true }) : target,
  mod
));

// E:/Work/apps/AntiFan/node_modules/ws/lib/constants.js
var require_constants = __commonJS({
  "E:/Work/apps/AntiFan/node_modules/ws/lib/constants.js"(exports, module) {
    "use strict";
    var BINARY_TYPES = ["nodebuffer", "arraybuffer", "fragments"];
    var hasBlob = typeof Blob !== "undefined";
    if (hasBlob) BINARY_TYPES.push("blob");
    module.exports = {
      BINARY_TYPES,
      CLOSE_TIMEOUT: 3e4,
      EMPTY_BUFFER: Buffer.alloc(0),
      GUID: "258EAFA5-E914-47DA-95CA-C5AB0DC85B11",
      hasBlob,
      kForOnEventAttribute: /* @__PURE__ */ Symbol("kIsForOnEventAttribute"),
      kListener: /* @__PURE__ */ Symbol("kListener"),
      kStatusCode: /* @__PURE__ */ Symbol("status-code"),
      kWebSocket: /* @__PURE__ */ Symbol("websocket"),
      NOOP: () => {
      }
    };
  }
});

// E:/Work/apps/AntiFan/node_modules/ws/lib/buffer-util.js
var require_buffer_util = __commonJS({
  "E:/Work/apps/AntiFan/node_modules/ws/lib/buffer-util.js"(exports, module) {
    "use strict";
    var { websocketMask, websocketUnmask } = __require("http");
    var { EMPTY_BUFFER } = require_constants();
    var FastBuffer = Buffer[Symbol.species];
    function concat(list, totalLength) {
      if (list.length === 0) return EMPTY_BUFFER;
      if (list.length === 1) return list[0];
      const target = Buffer.allocUnsafe(totalLength);
      let offset = 0;
      for (let i = 0; i < list.length; i++) {
        const buf = list[i];
        target.set(buf, offset);
        offset += buf.length;
      }
      if (offset < totalLength) {
        return new FastBuffer(target.buffer, target.byteOffset, offset);
      }
      return target;
    }
    function _mask(source, mask, output, offset, length) {
      for (let i = 0; i < length; i++) {
        output[offset + i] = source[i] ^ mask[i & 3];
      }
    }
    function _unmask(buffer, mask) {
      for (let i = 0; i < buffer.length; i++) {
        buffer[i] ^= mask[i & 3];
      }
    }
    function toArrayBuffer(buf) {
      if (buf.length === buf.buffer.byteLength) {
        return buf.buffer;
      }
      return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.length);
    }
    function toBuffer(data) {
      toBuffer.readOnly = true;
      if (Buffer.isBuffer(data)) return data;
      let buf;
      if (data instanceof ArrayBuffer) {
        buf = new FastBuffer(data);
      } else if (ArrayBuffer.isView(data)) {
        buf = new FastBuffer(data.buffer, data.byteOffset, data.byteLength);
      } else {
        buf = Buffer.from(data);
        toBuffer.readOnly = false;
      }
      return buf;
    }
    module.exports = {
      concat,
      mask: _mask,
      toArrayBuffer,
      toBuffer,
      unmask: _unmask
    };
    if (websocketMask) {
      module.exports.mask = function(source, mask, output, offset, length) {
        if (length < 24) _mask(source, mask, output, offset, length);
        else websocketMask(source, mask, output, offset, length);
      };
      module.exports.unmask = function(buffer, mask) {
        if (buffer.length < 24) _unmask(buffer, mask);
        else websocketUnmask(buffer, mask);
      };
    } else if (!process.env.WS_NO_BUFFER_UTIL) {
      try {
        const bufferUtil = __require("bufferutil");
        module.exports.mask = function(source, mask, output, offset, length) {
          if (length < 48) _mask(source, mask, output, offset, length);
          else bufferUtil.mask(source, mask, output, offset, length);
        };
        module.exports.unmask = function(buffer, mask) {
          if (buffer.length < 32) _unmask(buffer, mask);
          else bufferUtil.unmask(buffer, mask);
        };
      } catch (e) {
      }
    }
  }
});

// E:/Work/apps/AntiFan/node_modules/ws/lib/limiter.js
var require_limiter = __commonJS({
  "E:/Work/apps/AntiFan/node_modules/ws/lib/limiter.js"(exports, module) {
    "use strict";
    var kDone = /* @__PURE__ */ Symbol("kDone");
    var kRun = /* @__PURE__ */ Symbol("kRun");
    var Limiter = class {
      /**
       * Creates a new `Limiter`.
       *
       * @param {Number} [concurrency=Infinity] The maximum number of jobs allowed
       *     to run concurrently
       */
      constructor(concurrency) {
        this[kDone] = () => {
          this.pending--;
          this[kRun]();
        };
        this.concurrency = concurrency || Infinity;
        this.jobs = [];
        this.pending = 0;
      }
      /**
       * Adds a job to the queue.
       *
       * @param {Function} job The job to run
       * @public
       */
      add(job) {
        this.jobs.push(job);
        this[kRun]();
      }
      /**
       * Removes a job from the queue and runs it if possible.
       *
       * @private
       */
      [kRun]() {
        if (this.pending === this.concurrency) return;
        if (this.jobs.length) {
          const job = this.jobs.shift();
          this.pending++;
          job(this[kDone]);
        }
      }
    };
    module.exports = Limiter;
  }
});

// E:/Work/apps/AntiFan/node_modules/ws/lib/permessage-deflate.js
var require_permessage_deflate = __commonJS({
  "E:/Work/apps/AntiFan/node_modules/ws/lib/permessage-deflate.js"(exports, module) {
    "use strict";
    var zlib = __require("zlib");
    var bufferUtil = require_buffer_util();
    var Limiter = require_limiter();
    var { kStatusCode } = require_constants();
    var FastBuffer = Buffer[Symbol.species];
    var TRAILER = Buffer.from([0, 0, 255, 255]);
    var kPerMessageDeflate = /* @__PURE__ */ Symbol("permessage-deflate");
    var kTotalLength = /* @__PURE__ */ Symbol("total-length");
    var kCallback = /* @__PURE__ */ Symbol("callback");
    var kBuffers = /* @__PURE__ */ Symbol("buffers");
    var kError = /* @__PURE__ */ Symbol("error");
    var zlibLimiter;
    var PerMessageDeflate2 = class {
      /**
       * Creates a PerMessageDeflate instance.
       *
       * @param {Object} [options] Configuration options
       * @param {(Boolean|Number)} [options.clientMaxWindowBits] Advertise support
       *     for, or request, a custom client window size
       * @param {Boolean} [options.clientNoContextTakeover=false] Advertise/
       *     acknowledge disabling of client context takeover
       * @param {Number} [options.concurrencyLimit=10] The number of concurrent
       *     calls to zlib
       * @param {Boolean} [options.isServer=false] Create the instance in either
       *     server or client mode
       * @param {Number} [options.maxPayload=0] The maximum allowed message length
       * @param {(Boolean|Number)} [options.serverMaxWindowBits] Request/confirm the
       *     use of a custom server window size
       * @param {Boolean} [options.serverNoContextTakeover=false] Request/accept
       *     disabling of server context takeover
       * @param {Number} [options.threshold=1024] Size (in bytes) below which
       *     messages should not be compressed if context takeover is disabled
       * @param {Object} [options.zlibDeflateOptions] Options to pass to zlib on
       *     deflate
       * @param {Object} [options.zlibInflateOptions] Options to pass to zlib on
       *     inflate
       */
      constructor(options) {
        this._options = options || {};
        this._threshold = this._options.threshold !== void 0 ? this._options.threshold : 1024;
        this._maxPayload = this._options.maxPayload | 0;
        this._isServer = !!this._options.isServer;
        this._deflate = null;
        this._inflate = null;
        this.params = null;
        if (!zlibLimiter) {
          const concurrency = this._options.concurrencyLimit !== void 0 ? this._options.concurrencyLimit : 10;
          zlibLimiter = new Limiter(concurrency);
        }
      }
      /**
       * @type {String}
       */
      static get extensionName() {
        return "permessage-deflate";
      }
      /**
       * Create an extension negotiation offer.
       *
       * @return {Object} Extension parameters
       * @public
       */
      offer() {
        const params = {};
        if (this._options.serverNoContextTakeover) {
          params.server_no_context_takeover = true;
        }
        if (this._options.clientNoContextTakeover) {
          params.client_no_context_takeover = true;
        }
        if (this._options.serverMaxWindowBits) {
          params.server_max_window_bits = this._options.serverMaxWindowBits;
        }
        if (this._options.clientMaxWindowBits) {
          params.client_max_window_bits = this._options.clientMaxWindowBits;
        } else if (this._options.clientMaxWindowBits == null) {
          params.client_max_window_bits = true;
        }
        return params;
      }
      /**
       * Accept an extension negotiation offer/response.
       *
       * @param {Array} configurations The extension negotiation offers/reponse
       * @return {Object} Accepted configuration
       * @public
       */
      accept(configurations) {
        configurations = this.normalizeParams(configurations);
        this.params = this._isServer ? this.acceptAsServer(configurations) : this.acceptAsClient(configurations);
        return this.params;
      }
      /**
       * Releases all resources used by the extension.
       *
       * @public
       */
      cleanup() {
        if (this._inflate) {
          this._inflate.close();
          this._inflate = null;
        }
        if (this._deflate) {
          const callback = this._deflate[kCallback];
          this._deflate.close();
          this._deflate = null;
          if (callback) {
            callback(
              new Error(
                "The deflate stream was closed while data was being processed"
              )
            );
          }
        }
      }
      /**
       *  Accept an extension negotiation offer.
       *
       * @param {Array} offers The extension negotiation offers
       * @return {Object} Accepted configuration
       * @private
       */
      acceptAsServer(offers) {
        const opts = this._options;
        const accepted = offers.find((params) => {
          if (opts.serverNoContextTakeover === false && params.server_no_context_takeover || params.server_max_window_bits && (opts.serverMaxWindowBits === false || typeof opts.serverMaxWindowBits === "number" && opts.serverMaxWindowBits > params.server_max_window_bits) || typeof opts.clientMaxWindowBits === "number" && (typeof params.client_max_window_bits === "number" ? opts.clientMaxWindowBits > params.client_max_window_bits : !params.client_max_window_bits)) {
            return false;
          }
          return true;
        });
        if (!accepted) {
          throw new Error("None of the extension offers can be accepted");
        }
        if (opts.serverNoContextTakeover) {
          accepted.server_no_context_takeover = true;
        }
        if (opts.clientNoContextTakeover) {
          accepted.client_no_context_takeover = true;
        }
        if (typeof opts.serverMaxWindowBits === "number") {
          accepted.server_max_window_bits = opts.serverMaxWindowBits;
        }
        if (typeof opts.clientMaxWindowBits === "number") {
          accepted.client_max_window_bits = opts.clientMaxWindowBits;
        } else if (accepted.client_max_window_bits === true || opts.clientMaxWindowBits === false) {
          delete accepted.client_max_window_bits;
        }
        return accepted;
      }
      /**
       * Accept the extension negotiation response.
       *
       * @param {Array} response The extension negotiation response
       * @return {Object} Accepted configuration
       * @private
       */
      acceptAsClient(response) {
        const params = response[0];
        if (this._options.clientNoContextTakeover === false && params.client_no_context_takeover) {
          throw new Error('Unexpected parameter "client_no_context_takeover"');
        }
        if (!params.client_max_window_bits) {
          if (typeof this._options.clientMaxWindowBits === "number") {
            params.client_max_window_bits = this._options.clientMaxWindowBits;
          }
        } else if (this._options.clientMaxWindowBits === false || typeof this._options.clientMaxWindowBits === "number" && params.client_max_window_bits > this._options.clientMaxWindowBits) {
          throw new Error(
            'Unexpected or invalid parameter "client_max_window_bits"'
          );
        }
        return params;
      }
      /**
       * Normalize parameters.
       *
       * @param {Array} configurations The extension negotiation offers/reponse
       * @return {Array} The offers/response with normalized parameters
       * @private
       */
      normalizeParams(configurations) {
        configurations.forEach((params) => {
          Object.keys(params).forEach((key) => {
            let value = params[key];
            if (value.length > 1) {
              throw new Error(`Parameter "${key}" must have only a single value`);
            }
            value = value[0];
            if (key === "client_max_window_bits") {
              if (value !== true) {
                const num = +value;
                if (!Number.isInteger(num) || num < 8 || num > 15) {
                  throw new TypeError(
                    `Invalid value for parameter "${key}": ${value}`
                  );
                }
                value = num;
              } else if (!this._isServer) {
                throw new TypeError(
                  `Invalid value for parameter "${key}": ${value}`
                );
              }
            } else if (key === "server_max_window_bits") {
              const num = +value;
              if (!Number.isInteger(num) || num < 8 || num > 15) {
                throw new TypeError(
                  `Invalid value for parameter "${key}": ${value}`
                );
              }
              value = num;
            } else if (key === "client_no_context_takeover" || key === "server_no_context_takeover") {
              if (value !== true) {
                throw new TypeError(
                  `Invalid value for parameter "${key}": ${value}`
                );
              }
            } else {
              throw new Error(`Unknown parameter "${key}"`);
            }
            params[key] = value;
          });
        });
        return configurations;
      }
      /**
       * Decompress data. Concurrency limited.
       *
       * @param {Buffer} data Compressed data
       * @param {Boolean} fin Specifies whether or not this is the last fragment
       * @param {Function} callback Callback
       * @public
       */
      decompress(data, fin, callback) {
        zlibLimiter.add((done) => {
          this._decompress(data, fin, (err, result) => {
            done();
            callback(err, result);
          });
        });
      }
      /**
       * Compress data. Concurrency limited.
       *
       * @param {(Buffer|String)} data Data to compress
       * @param {Boolean} fin Specifies whether or not this is the last fragment
       * @param {Function} callback Callback
       * @public
       */
      compress(data, fin, callback) {
        zlibLimiter.add((done) => {
          this._compress(data, fin, (err, result) => {
            done();
            callback(err, result);
          });
        });
      }
      /**
       * Decompress data.
       *
       * @param {Buffer} data Compressed data
       * @param {Boolean} fin Specifies whether or not this is the last fragment
       * @param {Function} callback Callback
       * @private
       */
      _decompress(data, fin, callback) {
        const endpoint = this._isServer ? "client" : "server";
        if (!this._inflate) {
          const key = `${endpoint}_max_window_bits`;
          const windowBits = typeof this.params[key] !== "number" ? zlib.Z_DEFAULT_WINDOWBITS : this.params[key];
          this._inflate = zlib.createInflateRaw({
            ...this._options.zlibInflateOptions,
            windowBits
          });
          this._inflate[kPerMessageDeflate] = this;
          this._inflate[kTotalLength] = 0;
          this._inflate[kBuffers] = [];
          this._inflate.on("error", inflateOnError);
          this._inflate.on("data", inflateOnData);
        }
        this._inflate[kCallback] = callback;
        this._inflate.write(data);
        if (fin) this._inflate.write(TRAILER);
        this._inflate.flush(() => {
          const err = this._inflate[kError];
          if (err) {
            this._inflate.close();
            this._inflate = null;
            callback(err);
            return;
          }
          const data2 = bufferUtil.concat(
            this._inflate[kBuffers],
            this._inflate[kTotalLength]
          );
          if (this._inflate._readableState.endEmitted) {
            this._inflate.close();
            this._inflate = null;
          } else {
            this._inflate[kTotalLength] = 0;
            this._inflate[kBuffers] = [];
            if (fin && this.params[`${endpoint}_no_context_takeover`]) {
              this._inflate.reset();
            }
          }
          callback(null, data2);
        });
      }
      /**
       * Compress data.
       *
       * @param {(Buffer|String)} data Data to compress
       * @param {Boolean} fin Specifies whether or not this is the last fragment
       * @param {Function} callback Callback
       * @private
       */
      _compress(data, fin, callback) {
        const endpoint = this._isServer ? "server" : "client";
        if (!this._deflate) {
          const key = `${endpoint}_max_window_bits`;
          const windowBits = typeof this.params[key] !== "number" ? zlib.Z_DEFAULT_WINDOWBITS : this.params[key];
          this._deflate = zlib.createDeflateRaw({
            ...this._options.zlibDeflateOptions,
            windowBits
          });
          this._deflate[kTotalLength] = 0;
          this._deflate[kBuffers] = [];
          this._deflate.on("data", deflateOnData);
        }
        this._deflate[kCallback] = callback;
        this._deflate.write(data);
        this._deflate.flush(zlib.Z_SYNC_FLUSH, () => {
          if (!this._deflate) {
            return;
          }
          let data2 = bufferUtil.concat(
            this._deflate[kBuffers],
            this._deflate[kTotalLength]
          );
          if (fin) {
            data2 = new FastBuffer(data2.buffer, data2.byteOffset, data2.length - 4);
          }
          this._deflate[kCallback] = null;
          this._deflate[kTotalLength] = 0;
          this._deflate[kBuffers] = [];
          if (fin && this.params[`${endpoint}_no_context_takeover`]) {
            this._deflate.reset();
          }
          callback(null, data2);
        });
      }
    };
    module.exports = PerMessageDeflate2;
    function deflateOnData(chunk) {
      this[kBuffers].push(chunk);
      this[kTotalLength] += chunk.length;
    }
    function inflateOnData(chunk) {
      this[kTotalLength] += chunk.length;
      if (this[kPerMessageDeflate]._maxPayload < 1 || this[kTotalLength] <= this[kPerMessageDeflate]._maxPayload) {
        this[kBuffers].push(chunk);
        return;
      }
      this[kError] = new RangeError("Max payload size exceeded");
      this[kError].code = "WS_ERR_UNSUPPORTED_MESSAGE_LENGTH";
      this[kError][kStatusCode] = 1009;
      this.removeListener("data", inflateOnData);
      this.reset();
    }
    function inflateOnError(err) {
      this[kPerMessageDeflate]._inflate = null;
      if (this[kError]) {
        this[kCallback](this[kError]);
        return;
      }
      err[kStatusCode] = 1007;
      this[kCallback](err);
    }
  }
});

// E:/Work/apps/AntiFan/node_modules/ws/lib/validation.js
var require_validation = __commonJS({
  "E:/Work/apps/AntiFan/node_modules/ws/lib/validation.js"(exports, module) {
    "use strict";
    var { isUtf8 } = __require("buffer");
    var { hasBlob } = require_constants();
    var tokenChars = [
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      // 0 - 15
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      // 16 - 31
      0,
      1,
      0,
      1,
      1,
      1,
      1,
      1,
      0,
      0,
      1,
      1,
      0,
      1,
      1,
      0,
      // 32 - 47
      1,
      1,
      1,
      1,
      1,
      1,
      1,
      1,
      1,
      1,
      0,
      0,
      0,
      0,
      0,
      0,
      // 48 - 63
      0,
      1,
      1,
      1,
      1,
      1,
      1,
      1,
      1,
      1,
      1,
      1,
      1,
      1,
      1,
      1,
      // 64 - 79
      1,
      1,
      1,
      1,
      1,
      1,
      1,
      1,
      1,
      1,
      1,
      0,
      0,
      0,
      1,
      1,
      // 80 - 95
      1,
      1,
      1,
      1,
      1,
      1,
      1,
      1,
      1,
      1,
      1,
      1,
      1,
      1,
      1,
      1,
      // 96 - 111
      1,
      1,
      1,
      1,
      1,
      1,
      1,
      1,
      1,
      1,
      1,
      0,
      1,
      0,
      1,
      0
      // 112 - 127
    ];
    function isValidStatusCode(code) {
      return code >= 1e3 && code <= 1014 && code !== 1004 && code !== 1005 && code !== 1006 || code >= 3e3 && code <= 4999;
    }
    function _isValidUTF8(buf) {
      const len = buf.length;
      let i = 0;
      while (i < len) {
        if ((buf[i] & 128) === 0) {
          i++;
        } else if ((buf[i] & 224) === 192) {
          if (i + 1 === len || (buf[i + 1] & 192) !== 128 || (buf[i] & 254) === 192) {
            return false;
          }
          i += 2;
        } else if ((buf[i] & 240) === 224) {
          if (i + 2 >= len || (buf[i + 1] & 192) !== 128 || (buf[i + 2] & 192) !== 128 || buf[i] === 224 && (buf[i + 1] & 224) === 128 || // Overlong
          buf[i] === 237 && (buf[i + 1] & 224) === 160) {
            return false;
          }
          i += 3;
        } else if ((buf[i] & 248) === 240) {
          if (i + 3 >= len || (buf[i + 1] & 192) !== 128 || (buf[i + 2] & 192) !== 128 || (buf[i + 3] & 192) !== 128 || buf[i] === 240 && (buf[i + 1] & 240) === 128 || // Overlong
          buf[i] === 244 && buf[i + 1] > 143 || buf[i] > 244) {
            return false;
          }
          i += 4;
        } else {
          return false;
        }
      }
      return true;
    }
    function isBlob(value) {
      return hasBlob && typeof value === "object" && typeof value.arrayBuffer === "function" && typeof value.type === "string" && typeof value.stream === "function" && (value[Symbol.toStringTag] === "Blob" || value[Symbol.toStringTag] === "File");
    }
    module.exports = {
      isBlob,
      isValidStatusCode,
      isValidUTF8: _isValidUTF8,
      tokenChars
    };
    if (isUtf8) {
      module.exports.isValidUTF8 = function(buf) {
        return buf.length < 24 ? _isValidUTF8(buf) : isUtf8(buf);
      };
    } else if (!process.env.WS_NO_UTF_8_VALIDATE) {
      try {
        const isValidUTF8 = __require("utf-8-validate");
        module.exports.isValidUTF8 = function(buf) {
          return buf.length < 32 ? _isValidUTF8(buf) : isValidUTF8(buf);
        };
      } catch (e) {
      }
    }
  }
});

// E:/Work/apps/AntiFan/node_modules/ws/lib/receiver.js
var require_receiver = __commonJS({
  "E:/Work/apps/AntiFan/node_modules/ws/lib/receiver.js"(exports, module) {
    "use strict";
    var { Writable } = __require("stream");
    var PerMessageDeflate2 = require_permessage_deflate();
    var {
      BINARY_TYPES,
      EMPTY_BUFFER,
      kStatusCode,
      kWebSocket
    } = require_constants();
    var { concat, toArrayBuffer, unmask } = require_buffer_util();
    var { isValidStatusCode, isValidUTF8 } = require_validation();
    var FastBuffer = Buffer[Symbol.species];
    var GET_INFO = 0;
    var GET_PAYLOAD_LENGTH_16 = 1;
    var GET_PAYLOAD_LENGTH_64 = 2;
    var GET_MASK = 3;
    var GET_DATA = 4;
    var INFLATING = 5;
    var DEFER_EVENT = 6;
    var Receiver2 = class extends Writable {
      /**
       * Creates a Receiver instance.
       *
       * @param {Object} [options] Options object
       * @param {Boolean} [options.allowSynchronousEvents=true] Specifies whether
       *     any of the `'message'`, `'ping'`, and `'pong'` events can be emitted
       *     multiple times in the same tick
       * @param {String} [options.binaryType=nodebuffer] The type for binary data
       * @param {Object} [options.extensions] An object containing the negotiated
       *     extensions
       * @param {Boolean} [options.isServer=false] Specifies whether to operate in
       *     client or server mode
       * @param {Number} [options.maxBufferedChunks=0] The maximum number of
       *     buffered data chunks
       * @param {Number} [options.maxFragments=0] The maximum number of message
       *     fragments
       * @param {Number} [options.maxPayload=0] The maximum allowed message length
       * @param {Boolean} [options.skipUTF8Validation=false] Specifies whether or
       *     not to skip UTF-8 validation for text and close messages
       */
      constructor(options = {}) {
        super();
        this._allowSynchronousEvents = options.allowSynchronousEvents !== void 0 ? options.allowSynchronousEvents : true;
        this._binaryType = options.binaryType || BINARY_TYPES[0];
        this._extensions = options.extensions || {};
        this._isServer = !!options.isServer;
        this._maxBufferedChunks = options.maxBufferedChunks | 0;
        this._maxFragments = options.maxFragments | 0;
        this._maxPayload = options.maxPayload | 0;
        this._skipUTF8Validation = !!options.skipUTF8Validation;
        this[kWebSocket] = void 0;
        this._bufferedBytes = 0;
        this._buffers = [];
        this._compressed = false;
        this._payloadLength = 0;
        this._mask = void 0;
        this._fragmented = 0;
        this._masked = false;
        this._fin = false;
        this._opcode = 0;
        this._totalPayloadLength = 0;
        this._messageLength = 0;
        this._numFragments = 0;
        this._fragments = [];
        this._errored = false;
        this._loop = false;
        this._state = GET_INFO;
      }
      /**
       * Implements `Writable.prototype._write()`.
       *
       * @param {Buffer} chunk The chunk of data to write
       * @param {String} encoding The character encoding of `chunk`
       * @param {Function} cb Callback
       * @private
       */
      _write(chunk, encoding, cb) {
        if (this._opcode === 8 && this._state == GET_INFO) return cb();
        if (this._maxBufferedChunks > 0 && this._buffers.length >= this._maxBufferedChunks) {
          cb(
            this.createError(
              RangeError,
              "Too many buffered chunks",
              false,
              1008,
              "WS_ERR_TOO_MANY_BUFFERED_PARTS"
            )
          );
          return;
        }
        this._bufferedBytes += chunk.length;
        this._buffers.push(chunk);
        this.startLoop(cb);
      }
      /**
       * Consumes `n` bytes from the buffered data.
       *
       * @param {Number} n The number of bytes to consume
       * @return {Buffer} The consumed bytes
       * @private
       */
      consume(n) {
        this._bufferedBytes -= n;
        if (n === this._buffers[0].length) return this._buffers.shift();
        if (n < this._buffers[0].length) {
          const buf = this._buffers[0];
          this._buffers[0] = new FastBuffer(
            buf.buffer,
            buf.byteOffset + n,
            buf.length - n
          );
          return new FastBuffer(buf.buffer, buf.byteOffset, n);
        }
        const dst = Buffer.allocUnsafe(n);
        do {
          const buf = this._buffers[0];
          const offset = dst.length - n;
          if (n >= buf.length) {
            dst.set(this._buffers.shift(), offset);
          } else {
            dst.set(new Uint8Array(buf.buffer, buf.byteOffset, n), offset);
            this._buffers[0] = new FastBuffer(
              buf.buffer,
              buf.byteOffset + n,
              buf.length - n
            );
          }
          n -= buf.length;
        } while (n > 0);
        return dst;
      }
      /**
       * Starts the parsing loop.
       *
       * @param {Function} cb Callback
       * @private
       */
      startLoop(cb) {
        this._loop = true;
        do {
          switch (this._state) {
            case GET_INFO:
              this.getInfo(cb);
              break;
            case GET_PAYLOAD_LENGTH_16:
              this.getPayloadLength16(cb);
              break;
            case GET_PAYLOAD_LENGTH_64:
              this.getPayloadLength64(cb);
              break;
            case GET_MASK:
              this.getMask();
              break;
            case GET_DATA:
              this.getData(cb);
              break;
            case INFLATING:
            case DEFER_EVENT:
              this._loop = false;
              return;
          }
        } while (this._loop);
        if (!this._errored) cb();
      }
      /**
       * Reads the first two bytes of a frame.
       *
       * @param {Function} cb Callback
       * @private
       */
      getInfo(cb) {
        if (this._bufferedBytes < 2) {
          this._loop = false;
          return;
        }
        const buf = this.consume(2);
        if ((buf[0] & 48) !== 0) {
          const error = this.createError(
            RangeError,
            "RSV2 and RSV3 must be clear",
            true,
            1002,
            "WS_ERR_UNEXPECTED_RSV_2_3"
          );
          cb(error);
          return;
        }
        const compressed = (buf[0] & 64) === 64;
        if (compressed && !this._extensions[PerMessageDeflate2.extensionName]) {
          const error = this.createError(
            RangeError,
            "RSV1 must be clear",
            true,
            1002,
            "WS_ERR_UNEXPECTED_RSV_1"
          );
          cb(error);
          return;
        }
        this._fin = (buf[0] & 128) === 128;
        this._opcode = buf[0] & 15;
        this._payloadLength = buf[1] & 127;
        if (this._opcode === 0) {
          if (compressed) {
            const error = this.createError(
              RangeError,
              "RSV1 must be clear",
              true,
              1002,
              "WS_ERR_UNEXPECTED_RSV_1"
            );
            cb(error);
            return;
          }
          if (!this._fragmented) {
            const error = this.createError(
              RangeError,
              "invalid opcode 0",
              true,
              1002,
              "WS_ERR_INVALID_OPCODE"
            );
            cb(error);
            return;
          }
          this._opcode = this._fragmented;
        } else if (this._opcode === 1 || this._opcode === 2) {
          if (this._fragmented) {
            const error = this.createError(
              RangeError,
              `invalid opcode ${this._opcode}`,
              true,
              1002,
              "WS_ERR_INVALID_OPCODE"
            );
            cb(error);
            return;
          }
          this._compressed = compressed;
        } else if (this._opcode > 7 && this._opcode < 11) {
          if (!this._fin) {
            const error = this.createError(
              RangeError,
              "FIN must be set",
              true,
              1002,
              "WS_ERR_EXPECTED_FIN"
            );
            cb(error);
            return;
          }
          if (compressed) {
            const error = this.createError(
              RangeError,
              "RSV1 must be clear",
              true,
              1002,
              "WS_ERR_UNEXPECTED_RSV_1"
            );
            cb(error);
            return;
          }
          if (this._payloadLength > 125 || this._opcode === 8 && this._payloadLength === 1) {
            const error = this.createError(
              RangeError,
              `invalid payload length ${this._payloadLength}`,
              true,
              1002,
              "WS_ERR_INVALID_CONTROL_PAYLOAD_LENGTH"
            );
            cb(error);
            return;
          }
        } else {
          const error = this.createError(
            RangeError,
            `invalid opcode ${this._opcode}`,
            true,
            1002,
            "WS_ERR_INVALID_OPCODE"
          );
          cb(error);
          return;
        }
        if (!this._fin && !this._fragmented) this._fragmented = this._opcode;
        this._masked = (buf[1] & 128) === 128;
        if (this._isServer) {
          if (!this._masked) {
            const error = this.createError(
              RangeError,
              "MASK must be set",
              true,
              1002,
              "WS_ERR_EXPECTED_MASK"
            );
            cb(error);
            return;
          }
        } else if (this._masked) {
          const error = this.createError(
            RangeError,
            "MASK must be clear",
            true,
            1002,
            "WS_ERR_UNEXPECTED_MASK"
          );
          cb(error);
          return;
        }
        if (this._payloadLength === 126) this._state = GET_PAYLOAD_LENGTH_16;
        else if (this._payloadLength === 127) this._state = GET_PAYLOAD_LENGTH_64;
        else this.haveLength(cb);
      }
      /**
       * Gets extended payload length (7+16).
       *
       * @param {Function} cb Callback
       * @private
       */
      getPayloadLength16(cb) {
        if (this._bufferedBytes < 2) {
          this._loop = false;
          return;
        }
        this._payloadLength = this.consume(2).readUInt16BE(0);
        this.haveLength(cb);
      }
      /**
       * Gets extended payload length (7+64).
       *
       * @param {Function} cb Callback
       * @private
       */
      getPayloadLength64(cb) {
        if (this._bufferedBytes < 8) {
          this._loop = false;
          return;
        }
        const buf = this.consume(8);
        const num = buf.readUInt32BE(0);
        if (num > Math.pow(2, 53 - 32) - 1) {
          const error = this.createError(
            RangeError,
            "Unsupported WebSocket frame: payload length > 2^53 - 1",
            false,
            1009,
            "WS_ERR_UNSUPPORTED_DATA_PAYLOAD_LENGTH"
          );
          cb(error);
          return;
        }
        this._payloadLength = num * Math.pow(2, 32) + buf.readUInt32BE(4);
        this.haveLength(cb);
      }
      /**
       * Payload length has been read.
       *
       * @param {Function} cb Callback
       * @private
       */
      haveLength(cb) {
        if (this._payloadLength && this._opcode < 8) {
          this._totalPayloadLength += this._payloadLength;
          if (this._totalPayloadLength > this._maxPayload && this._maxPayload > 0) {
            const error = this.createError(
              RangeError,
              "Max payload size exceeded",
              false,
              1009,
              "WS_ERR_UNSUPPORTED_MESSAGE_LENGTH"
            );
            cb(error);
            return;
          }
        }
        if (this._masked) this._state = GET_MASK;
        else this._state = GET_DATA;
      }
      /**
       * Reads mask bytes.
       *
       * @private
       */
      getMask() {
        if (this._bufferedBytes < 4) {
          this._loop = false;
          return;
        }
        this._mask = this.consume(4);
        this._state = GET_DATA;
      }
      /**
       * Reads data bytes.
       *
       * @param {Function} cb Callback
       * @private
       */
      getData(cb) {
        let data = EMPTY_BUFFER;
        if (this._payloadLength) {
          if (this._bufferedBytes < this._payloadLength) {
            this._loop = false;
            return;
          }
          data = this.consume(this._payloadLength);
          if (this._masked && (this._mask[0] | this._mask[1] | this._mask[2] | this._mask[3]) !== 0) {
            unmask(data, this._mask);
          }
        }
        this._mask = void 0;
        if (this._opcode > 7) {
          this.controlMessage(data, cb);
          return;
        }
        if (this._maxFragments > 0 && ++this._numFragments > this._maxFragments) {
          const error = this.createError(
            RangeError,
            "Too many message fragments",
            false,
            1008,
            "WS_ERR_TOO_MANY_BUFFERED_PARTS"
          );
          cb(error);
          return;
        }
        if (this._compressed) {
          this._state = INFLATING;
          this.decompress(data, cb);
          return;
        }
        if (data.length) {
          this._messageLength = this._totalPayloadLength;
          this._fragments.push(data);
        }
        this.dataMessage(cb);
      }
      /**
       * Decompresses data.
       *
       * @param {Buffer} data Compressed data
       * @param {Function} cb Callback
       * @private
       */
      decompress(data, cb) {
        const perMessageDeflate = this._extensions[PerMessageDeflate2.extensionName];
        perMessageDeflate.decompress(data, this._fin, (err, buf) => {
          if (err) return cb(err);
          if (buf.length) {
            this._messageLength += buf.length;
            if (this._messageLength > this._maxPayload && this._maxPayload > 0) {
              const error = this.createError(
                RangeError,
                "Max payload size exceeded",
                false,
                1009,
                "WS_ERR_UNSUPPORTED_MESSAGE_LENGTH"
              );
              cb(error);
              return;
            }
            this._fragments.push(buf);
          }
          this.dataMessage(cb);
          if (this._state === GET_INFO) this.startLoop(cb);
        });
      }
      /**
       * Handles a data message.
       *
       * @param {Function} cb Callback
       * @private
       */
      dataMessage(cb) {
        if (!this._fin) {
          this._state = GET_INFO;
          return;
        }
        const messageLength = this._messageLength;
        const fragments = this._fragments;
        this._totalPayloadLength = 0;
        this._messageLength = 0;
        this._fragmented = 0;
        this._numFragments = 0;
        this._fragments = [];
        if (this._opcode === 2) {
          let data;
          if (this._binaryType === "nodebuffer") {
            data = concat(fragments, messageLength);
          } else if (this._binaryType === "arraybuffer") {
            data = toArrayBuffer(concat(fragments, messageLength));
          } else if (this._binaryType === "blob") {
            data = new Blob(fragments);
          } else {
            data = fragments;
          }
          if (this._allowSynchronousEvents) {
            this.emit("message", data, true);
            this._state = GET_INFO;
          } else {
            this._state = DEFER_EVENT;
            setImmediate(() => {
              this.emit("message", data, true);
              this._state = GET_INFO;
              this.startLoop(cb);
            });
          }
        } else {
          const buf = concat(fragments, messageLength);
          if (!this._skipUTF8Validation && !isValidUTF8(buf)) {
            const error = this.createError(
              Error,
              "invalid UTF-8 sequence",
              true,
              1007,
              "WS_ERR_INVALID_UTF8"
            );
            cb(error);
            return;
          }
          if (this._state === INFLATING || this._allowSynchronousEvents) {
            this.emit("message", buf, false);
            this._state = GET_INFO;
          } else {
            this._state = DEFER_EVENT;
            setImmediate(() => {
              this.emit("message", buf, false);
              this._state = GET_INFO;
              this.startLoop(cb);
            });
          }
        }
      }
      /**
       * Handles a control message.
       *
       * @param {Buffer} data Data to handle
       * @return {(Error|RangeError|undefined)} A possible error
       * @private
       */
      controlMessage(data, cb) {
        if (this._opcode === 8) {
          if (data.length === 0) {
            this._loop = false;
            this.emit("conclude", 1005, EMPTY_BUFFER);
            this.end();
          } else {
            const code = data.readUInt16BE(0);
            if (!isValidStatusCode(code)) {
              const error = this.createError(
                RangeError,
                `invalid status code ${code}`,
                true,
                1002,
                "WS_ERR_INVALID_CLOSE_CODE"
              );
              cb(error);
              return;
            }
            const buf = new FastBuffer(
              data.buffer,
              data.byteOffset + 2,
              data.length - 2
            );
            if (!this._skipUTF8Validation && !isValidUTF8(buf)) {
              const error = this.createError(
                Error,
                "invalid UTF-8 sequence",
                true,
                1007,
                "WS_ERR_INVALID_UTF8"
              );
              cb(error);
              return;
            }
            this._loop = false;
            this.emit("conclude", code, buf);
            this.end();
          }
          this._state = GET_INFO;
          return;
        }
        if (this._allowSynchronousEvents) {
          this.emit(this._opcode === 9 ? "ping" : "pong", data);
          this._state = GET_INFO;
        } else {
          this._state = DEFER_EVENT;
          setImmediate(() => {
            this.emit(this._opcode === 9 ? "ping" : "pong", data);
            this._state = GET_INFO;
            this.startLoop(cb);
          });
        }
      }
      /**
       * Builds an error object.
       *
       * @param {function(new:Error|RangeError)} ErrorCtor The error constructor
       * @param {String} message The error message
       * @param {Boolean} prefix Specifies whether or not to add a default prefix to
       *     `message`
       * @param {Number} statusCode The status code
       * @param {String} errorCode The exposed error code
       * @return {(Error|RangeError)} The error
       * @private
       */
      createError(ErrorCtor, message, prefix, statusCode, errorCode) {
        this._loop = false;
        this._errored = true;
        const err = new ErrorCtor(
          prefix ? `Invalid WebSocket frame: ${message}` : message
        );
        Error.captureStackTrace(err, this.createError);
        err.code = errorCode;
        err[kStatusCode] = statusCode;
        return err;
      }
    };
    module.exports = Receiver2;
  }
});

// E:/Work/apps/AntiFan/node_modules/ws/lib/sender.js
var require_sender = __commonJS({
  "E:/Work/apps/AntiFan/node_modules/ws/lib/sender.js"(exports, module) {
    "use strict";
    var { Duplex } = __require("stream");
    var { randomFillSync } = __require("crypto");
    var {
      types: { isUint8Array }
    } = __require("util");
    var PerMessageDeflate2 = require_permessage_deflate();
    var { EMPTY_BUFFER, kWebSocket, NOOP } = require_constants();
    var { isBlob, isValidStatusCode } = require_validation();
    var { mask: applyMask, toBuffer } = require_buffer_util();
    var kByteLength = /* @__PURE__ */ Symbol("kByteLength");
    var maskBuffer = Buffer.alloc(4);
    var RANDOM_POOL_SIZE = 8 * 1024;
    var randomPool;
    var randomPoolPointer = RANDOM_POOL_SIZE;
    var DEFAULT = 0;
    var DEFLATING = 1;
    var GET_BLOB_DATA = 2;
    var Sender2 = class _Sender {
      /**
       * Creates a Sender instance.
       *
       * @param {Duplex} socket The connection socket
       * @param {Object} [extensions] An object containing the negotiated extensions
       * @param {Function} [generateMask] The function used to generate the masking
       *     key
       */
      constructor(socket, extensions, generateMask) {
        this._extensions = extensions || {};
        if (generateMask) {
          this._generateMask = generateMask;
          this._maskBuffer = Buffer.alloc(4);
        }
        this._socket = socket;
        this._firstFragment = true;
        this._compress = false;
        this._bufferedBytes = 0;
        this._queue = [];
        this._state = DEFAULT;
        this.onerror = NOOP;
        this[kWebSocket] = void 0;
      }
      /**
       * Frames a piece of data according to the HyBi WebSocket protocol.
       *
       * @param {(Buffer|String)} data The data to frame
       * @param {Object} options Options object
       * @param {Boolean} [options.fin=false] Specifies whether or not to set the
       *     FIN bit
       * @param {Function} [options.generateMask] The function used to generate the
       *     masking key
       * @param {Boolean} [options.mask=false] Specifies whether or not to mask
       *     `data`
       * @param {Buffer} [options.maskBuffer] The buffer used to store the masking
       *     key
       * @param {Number} options.opcode The opcode
       * @param {Boolean} [options.readOnly=false] Specifies whether `data` can be
       *     modified
       * @param {Boolean} [options.rsv1=false] Specifies whether or not to set the
       *     RSV1 bit
       * @return {(Buffer|String)[]} The framed data
       * @public
       */
      static frame(data, options) {
        let mask;
        let merge = false;
        let offset = 2;
        let skipMasking = false;
        if (options.mask) {
          mask = options.maskBuffer || maskBuffer;
          if (options.generateMask) {
            options.generateMask(mask);
          } else {
            if (randomPoolPointer === RANDOM_POOL_SIZE) {
              if (randomPool === void 0) {
                randomPool = Buffer.alloc(RANDOM_POOL_SIZE);
              }
              randomFillSync(randomPool, 0, RANDOM_POOL_SIZE);
              randomPoolPointer = 0;
            }
            mask[0] = randomPool[randomPoolPointer++];
            mask[1] = randomPool[randomPoolPointer++];
            mask[2] = randomPool[randomPoolPointer++];
            mask[3] = randomPool[randomPoolPointer++];
          }
          skipMasking = (mask[0] | mask[1] | mask[2] | mask[3]) === 0;
          offset = 6;
        }
        let dataLength;
        if (typeof data === "string") {
          if ((!options.mask || skipMasking) && options[kByteLength] !== void 0) {
            dataLength = options[kByteLength];
          } else {
            data = Buffer.from(data);
            dataLength = data.length;
          }
        } else {
          dataLength = data.length;
          merge = options.mask && options.readOnly && !skipMasking;
        }
        let payloadLength = dataLength;
        if (dataLength >= 65536) {
          offset += 8;
          payloadLength = 127;
        } else if (dataLength > 125) {
          offset += 2;
          payloadLength = 126;
        }
        const target = Buffer.allocUnsafe(merge ? dataLength + offset : offset);
        target[0] = options.fin ? options.opcode | 128 : options.opcode;
        if (options.rsv1) target[0] |= 64;
        target[1] = payloadLength;
        if (payloadLength === 126) {
          target.writeUInt16BE(dataLength, 2);
        } else if (payloadLength === 127) {
          target[2] = target[3] = 0;
          target.writeUIntBE(dataLength, 4, 6);
        }
        if (!options.mask) {
          return dataLength ? [target, data] : [target];
        }
        target[1] |= 128;
        target[offset - 4] = mask[0];
        target[offset - 3] = mask[1];
        target[offset - 2] = mask[2];
        target[offset - 1] = mask[3];
        if (!dataLength) return [target];
        if (skipMasking) return [target, data];
        if (merge) {
          applyMask(data, mask, target, offset, dataLength);
          return [target];
        }
        applyMask(data, mask, data, 0, dataLength);
        return [target, data];
      }
      /**
       * Sends a close message to the other peer.
       *
       * @param {Number} [code] The status code component of the body
       * @param {(String|Buffer)} [data] The message component of the body
       * @param {Boolean} [mask=false] Specifies whether or not to mask the message
       * @param {Function} [cb] Callback
       * @public
       */
      close(code, data, mask, cb) {
        let buf;
        if (code === void 0) {
          buf = EMPTY_BUFFER;
        } else if (typeof code !== "number" || !isValidStatusCode(code)) {
          throw new TypeError("First argument must be a valid error code number");
        } else if (data === void 0 || !data.length) {
          buf = Buffer.allocUnsafe(2);
          buf.writeUInt16BE(code, 0);
        } else {
          const length = Buffer.byteLength(data);
          if (length > 123) {
            throw new RangeError("The message must not be greater than 123 bytes");
          }
          buf = Buffer.allocUnsafe(2 + length);
          buf.writeUInt16BE(code, 0);
          if (typeof data === "string") {
            buf.write(data, 2);
          } else if (isUint8Array(data)) {
            buf.set(data, 2);
          } else {
            throw new TypeError("Second argument must be a string or a Uint8Array");
          }
        }
        const options = {
          [kByteLength]: buf.length,
          fin: true,
          generateMask: this._generateMask,
          mask,
          maskBuffer: this._maskBuffer,
          opcode: 8,
          readOnly: false,
          rsv1: false
        };
        if (this._state !== DEFAULT) {
          this.enqueue([this.dispatch, buf, false, options, cb]);
        } else {
          this.sendFrame(_Sender.frame(buf, options), cb);
        }
      }
      /**
       * Sends a ping message to the other peer.
       *
       * @param {*} data The message to send
       * @param {Boolean} [mask=false] Specifies whether or not to mask `data`
       * @param {Function} [cb] Callback
       * @public
       */
      ping(data, mask, cb) {
        let byteLength;
        let readOnly;
        if (typeof data === "string") {
          byteLength = Buffer.byteLength(data);
          readOnly = false;
        } else if (isBlob(data)) {
          byteLength = data.size;
          readOnly = false;
        } else {
          data = toBuffer(data);
          byteLength = data.length;
          readOnly = toBuffer.readOnly;
        }
        if (byteLength > 125) {
          throw new RangeError("The data size must not be greater than 125 bytes");
        }
        const options = {
          [kByteLength]: byteLength,
          fin: true,
          generateMask: this._generateMask,
          mask,
          maskBuffer: this._maskBuffer,
          opcode: 9,
          readOnly,
          rsv1: false
        };
        if (isBlob(data)) {
          if (this._state !== DEFAULT) {
            this.enqueue([this.getBlobData, data, false, options, cb]);
          } else {
            this.getBlobData(data, false, options, cb);
          }
        } else if (this._state !== DEFAULT) {
          this.enqueue([this.dispatch, data, false, options, cb]);
        } else {
          this.sendFrame(_Sender.frame(data, options), cb);
        }
      }
      /**
       * Sends a pong message to the other peer.
       *
       * @param {*} data The message to send
       * @param {Boolean} [mask=false] Specifies whether or not to mask `data`
       * @param {Function} [cb] Callback
       * @public
       */
      pong(data, mask, cb) {
        let byteLength;
        let readOnly;
        if (typeof data === "string") {
          byteLength = Buffer.byteLength(data);
          readOnly = false;
        } else if (isBlob(data)) {
          byteLength = data.size;
          readOnly = false;
        } else {
          data = toBuffer(data);
          byteLength = data.length;
          readOnly = toBuffer.readOnly;
        }
        if (byteLength > 125) {
          throw new RangeError("The data size must not be greater than 125 bytes");
        }
        const options = {
          [kByteLength]: byteLength,
          fin: true,
          generateMask: this._generateMask,
          mask,
          maskBuffer: this._maskBuffer,
          opcode: 10,
          readOnly,
          rsv1: false
        };
        if (isBlob(data)) {
          if (this._state !== DEFAULT) {
            this.enqueue([this.getBlobData, data, false, options, cb]);
          } else {
            this.getBlobData(data, false, options, cb);
          }
        } else if (this._state !== DEFAULT) {
          this.enqueue([this.dispatch, data, false, options, cb]);
        } else {
          this.sendFrame(_Sender.frame(data, options), cb);
        }
      }
      /**
       * Sends a data message to the other peer.
       *
       * @param {*} data The message to send
       * @param {Object} options Options object
       * @param {Boolean} [options.binary=false] Specifies whether `data` is binary
       *     or text
       * @param {Boolean} [options.compress=false] Specifies whether or not to
       *     compress `data`
       * @param {Boolean} [options.fin=false] Specifies whether the fragment is the
       *     last one
       * @param {Boolean} [options.mask=false] Specifies whether or not to mask
       *     `data`
       * @param {Function} [cb] Callback
       * @public
       */
      send(data, options, cb) {
        const perMessageDeflate = this._extensions[PerMessageDeflate2.extensionName];
        let opcode = options.binary ? 2 : 1;
        let rsv1 = options.compress;
        let byteLength;
        let readOnly;
        if (typeof data === "string") {
          byteLength = Buffer.byteLength(data);
          readOnly = false;
        } else if (isBlob(data)) {
          byteLength = data.size;
          readOnly = false;
        } else {
          data = toBuffer(data);
          byteLength = data.length;
          readOnly = toBuffer.readOnly;
        }
        if (this._firstFragment) {
          this._firstFragment = false;
          if (rsv1 && perMessageDeflate && perMessageDeflate.params[perMessageDeflate._isServer ? "server_no_context_takeover" : "client_no_context_takeover"]) {
            rsv1 = byteLength >= perMessageDeflate._threshold;
          }
          this._compress = rsv1;
        } else {
          rsv1 = false;
          opcode = 0;
        }
        if (options.fin) this._firstFragment = true;
        const opts = {
          [kByteLength]: byteLength,
          fin: options.fin,
          generateMask: this._generateMask,
          mask: options.mask,
          maskBuffer: this._maskBuffer,
          opcode,
          readOnly,
          rsv1
        };
        if (isBlob(data)) {
          if (this._state !== DEFAULT) {
            this.enqueue([this.getBlobData, data, this._compress, opts, cb]);
          } else {
            this.getBlobData(data, this._compress, opts, cb);
          }
        } else if (this._state !== DEFAULT) {
          this.enqueue([this.dispatch, data, this._compress, opts, cb]);
        } else {
          this.dispatch(data, this._compress, opts, cb);
        }
      }
      /**
       * Gets the contents of a blob as binary data.
       *
       * @param {Blob} blob The blob
       * @param {Boolean} [compress=false] Specifies whether or not to compress
       *     the data
       * @param {Object} options Options object
       * @param {Boolean} [options.fin=false] Specifies whether or not to set the
       *     FIN bit
       * @param {Function} [options.generateMask] The function used to generate the
       *     masking key
       * @param {Boolean} [options.mask=false] Specifies whether or not to mask
       *     `data`
       * @param {Buffer} [options.maskBuffer] The buffer used to store the masking
       *     key
       * @param {Number} options.opcode The opcode
       * @param {Boolean} [options.readOnly=false] Specifies whether `data` can be
       *     modified
       * @param {Boolean} [options.rsv1=false] Specifies whether or not to set the
       *     RSV1 bit
       * @param {Function} [cb] Callback
       * @private
       */
      getBlobData(blob, compress, options, cb) {
        this._bufferedBytes += options[kByteLength];
        this._state = GET_BLOB_DATA;
        blob.arrayBuffer().then((arrayBuffer) => {
          if (this._socket.destroyed) {
            const err = new Error(
              "The socket was closed while the blob was being read"
            );
            process.nextTick(callCallbacks, this, err, cb);
            return;
          }
          this._bufferedBytes -= options[kByteLength];
          const data = toBuffer(arrayBuffer);
          if (!compress) {
            this._state = DEFAULT;
            this.sendFrame(_Sender.frame(data, options), cb);
            this.dequeue();
          } else {
            this.dispatch(data, compress, options, cb);
          }
        }).catch((err) => {
          process.nextTick(onError, this, err, cb);
        });
      }
      /**
       * Dispatches a message.
       *
       * @param {(Buffer|String)} data The message to send
       * @param {Boolean} [compress=false] Specifies whether or not to compress
       *     `data`
       * @param {Object} options Options object
       * @param {Boolean} [options.fin=false] Specifies whether or not to set the
       *     FIN bit
       * @param {Function} [options.generateMask] The function used to generate the
       *     masking key
       * @param {Boolean} [options.mask=false] Specifies whether or not to mask
       *     `data`
       * @param {Buffer} [options.maskBuffer] The buffer used to store the masking
       *     key
       * @param {Number} options.opcode The opcode
       * @param {Boolean} [options.readOnly=false] Specifies whether `data` can be
       *     modified
       * @param {Boolean} [options.rsv1=false] Specifies whether or not to set the
       *     RSV1 bit
       * @param {Function} [cb] Callback
       * @private
       */
      dispatch(data, compress, options, cb) {
        if (!compress) {
          this.sendFrame(_Sender.frame(data, options), cb);
          return;
        }
        const perMessageDeflate = this._extensions[PerMessageDeflate2.extensionName];
        this._bufferedBytes += options[kByteLength];
        this._state = DEFLATING;
        perMessageDeflate.compress(data, options.fin, (_, buf) => {
          if (this._socket.destroyed) {
            const err = new Error(
              "The socket was closed while data was being compressed"
            );
            callCallbacks(this, err, cb);
            return;
          }
          this._bufferedBytes -= options[kByteLength];
          this._state = DEFAULT;
          options.readOnly = false;
          this.sendFrame(_Sender.frame(buf, options), cb);
          this.dequeue();
        });
      }
      /**
       * Executes queued send operations.
       *
       * @private
       */
      dequeue() {
        while (this._state === DEFAULT && this._queue.length) {
          const params = this._queue.shift();
          this._bufferedBytes -= params[3][kByteLength];
          Reflect.apply(params[0], this, params.slice(1));
        }
      }
      /**
       * Enqueues a send operation.
       *
       * @param {Array} params Send operation parameters.
       * @private
       */
      enqueue(params) {
        this._bufferedBytes += params[3][kByteLength];
        this._queue.push(params);
      }
      /**
       * Sends a frame.
       *
       * @param {(Buffer | String)[]} list The frame to send
       * @param {Function} [cb] Callback
       * @private
       */
      sendFrame(list, cb) {
        if (list.length === 2) {
          this._socket.cork();
          this._socket.write(list[0]);
          this._socket.write(list[1], cb);
          this._socket.uncork();
        } else {
          this._socket.write(list[0], cb);
        }
      }
    };
    module.exports = Sender2;
    function callCallbacks(sender, err, cb) {
      if (typeof cb === "function") cb(err);
      for (let i = 0; i < sender._queue.length; i++) {
        const params = sender._queue[i];
        const callback = params[params.length - 1];
        if (typeof callback === "function") callback(err);
      }
    }
    function onError(sender, err, cb) {
      callCallbacks(sender, err, cb);
      sender.onerror(err);
    }
  }
});

// E:/Work/apps/AntiFan/node_modules/ws/lib/event-target.js
var require_event_target = __commonJS({
  "E:/Work/apps/AntiFan/node_modules/ws/lib/event-target.js"(exports, module) {
    "use strict";
    var { kForOnEventAttribute, kListener } = require_constants();
    var kCode = /* @__PURE__ */ Symbol("kCode");
    var kData = /* @__PURE__ */ Symbol("kData");
    var kError = /* @__PURE__ */ Symbol("kError");
    var kMessage = /* @__PURE__ */ Symbol("kMessage");
    var kReason = /* @__PURE__ */ Symbol("kReason");
    var kTarget = /* @__PURE__ */ Symbol("kTarget");
    var kType = /* @__PURE__ */ Symbol("kType");
    var kWasClean = /* @__PURE__ */ Symbol("kWasClean");
    var Event = class {
      /**
       * Create a new `Event`.
       *
       * @param {String} type The name of the event
       * @throws {TypeError} If the `type` argument is not specified
       */
      constructor(type) {
        this[kTarget] = null;
        this[kType] = type;
      }
      /**
       * @type {*}
       */
      get target() {
        return this[kTarget];
      }
      /**
       * @type {String}
       */
      get type() {
        return this[kType];
      }
    };
    Object.defineProperty(Event.prototype, "target", { enumerable: true });
    Object.defineProperty(Event.prototype, "type", { enumerable: true });
    var CloseEvent = class extends Event {
      /**
       * Create a new `CloseEvent`.
       *
       * @param {String} type The name of the event
       * @param {Object} [options] A dictionary object that allows for setting
       *     attributes via object members of the same name
       * @param {Number} [options.code=0] The status code explaining why the
       *     connection was closed
       * @param {String} [options.reason=''] A human-readable string explaining why
       *     the connection was closed
       * @param {Boolean} [options.wasClean=false] Indicates whether or not the
       *     connection was cleanly closed
       */
      constructor(type, options = {}) {
        super(type);
        this[kCode] = options.code === void 0 ? 0 : options.code;
        this[kReason] = options.reason === void 0 ? "" : options.reason;
        this[kWasClean] = options.wasClean === void 0 ? false : options.wasClean;
      }
      /**
       * @type {Number}
       */
      get code() {
        return this[kCode];
      }
      /**
       * @type {String}
       */
      get reason() {
        return this[kReason];
      }
      /**
       * @type {Boolean}
       */
      get wasClean() {
        return this[kWasClean];
      }
    };
    Object.defineProperty(CloseEvent.prototype, "code", { enumerable: true });
    Object.defineProperty(CloseEvent.prototype, "reason", { enumerable: true });
    Object.defineProperty(CloseEvent.prototype, "wasClean", { enumerable: true });
    var ErrorEvent = class extends Event {
      /**
       * Create a new `ErrorEvent`.
       *
       * @param {String} type The name of the event
       * @param {Object} [options] A dictionary object that allows for setting
       *     attributes via object members of the same name
       * @param {*} [options.error=null] The error that generated this event
       * @param {String} [options.message=''] The error message
       */
      constructor(type, options = {}) {
        super(type);
        this[kError] = options.error === void 0 ? null : options.error;
        this[kMessage] = options.message === void 0 ? "" : options.message;
      }
      /**
       * @type {*}
       */
      get error() {
        return this[kError];
      }
      /**
       * @type {String}
       */
      get message() {
        return this[kMessage];
      }
    };
    Object.defineProperty(ErrorEvent.prototype, "error", { enumerable: true });
    Object.defineProperty(ErrorEvent.prototype, "message", { enumerable: true });
    var MessageEvent = class extends Event {
      /**
       * Create a new `MessageEvent`.
       *
       * @param {String} type The name of the event
       * @param {Object} [options] A dictionary object that allows for setting
       *     attributes via object members of the same name
       * @param {*} [options.data=null] The message content
       */
      constructor(type, options = {}) {
        super(type);
        this[kData] = options.data === void 0 ? null : options.data;
      }
      /**
       * @type {*}
       */
      get data() {
        return this[kData];
      }
    };
    Object.defineProperty(MessageEvent.prototype, "data", { enumerable: true });
    var EventTarget = {
      /**
       * Register an event listener.
       *
       * @param {String} type A string representing the event type to listen for
       * @param {(Function|Object)} handler The listener to add
       * @param {Object} [options] An options object specifies characteristics about
       *     the event listener
       * @param {Boolean} [options.once=false] A `Boolean` indicating that the
       *     listener should be invoked at most once after being added. If `true`,
       *     the listener would be automatically removed when invoked.
       * @public
       */
      addEventListener(type, handler, options = {}) {
        for (const listener of this.listeners(type)) {
          if (!options[kForOnEventAttribute] && listener[kListener] === handler && !listener[kForOnEventAttribute]) {
            return;
          }
        }
        let wrapper;
        if (type === "message") {
          wrapper = function onMessage(data, isBinary) {
            const event = new MessageEvent("message", {
              data: isBinary ? data : data.toString()
            });
            event[kTarget] = this;
            callListener(handler, this, event);
          };
        } else if (type === "close") {
          wrapper = function onClose(code, message) {
            const event = new CloseEvent("close", {
              code,
              reason: message.toString(),
              wasClean: this._closeFrameReceived && this._closeFrameSent
            });
            event[kTarget] = this;
            callListener(handler, this, event);
          };
        } else if (type === "error") {
          wrapper = function onError(error) {
            const event = new ErrorEvent("error", {
              error,
              message: error.message
            });
            event[kTarget] = this;
            callListener(handler, this, event);
          };
        } else if (type === "open") {
          wrapper = function onOpen() {
            const event = new Event("open");
            event[kTarget] = this;
            callListener(handler, this, event);
          };
        } else {
          return;
        }
        wrapper[kForOnEventAttribute] = !!options[kForOnEventAttribute];
        wrapper[kListener] = handler;
        if (options.once) {
          this.once(type, wrapper);
        } else {
          this.on(type, wrapper);
        }
      },
      /**
       * Remove an event listener.
       *
       * @param {String} type A string representing the event type to remove
       * @param {(Function|Object)} handler The listener to remove
       * @public
       */
      removeEventListener(type, handler) {
        for (const listener of this.listeners(type)) {
          if (listener[kListener] === handler && !listener[kForOnEventAttribute]) {
            this.removeListener(type, listener);
            break;
          }
        }
      }
    };
    module.exports = {
      CloseEvent,
      ErrorEvent,
      Event,
      EventTarget,
      MessageEvent
    };
    function callListener(listener, thisArg, event) {
      if (typeof listener === "object" && listener.handleEvent) {
        listener.handleEvent.call(listener, event);
      } else {
        listener.call(thisArg, event);
      }
    }
  }
});

// E:/Work/apps/AntiFan/node_modules/ws/lib/extension.js
var require_extension = __commonJS({
  "E:/Work/apps/AntiFan/node_modules/ws/lib/extension.js"(exports, module) {
    "use strict";
    var { tokenChars } = require_validation();
    function push(dest, name, elem) {
      if (dest[name] === void 0) dest[name] = [elem];
      else dest[name].push(elem);
    }
    function parse(header) {
      const offers = /* @__PURE__ */ Object.create(null);
      let params = /* @__PURE__ */ Object.create(null);
      let mustUnescape = false;
      let isEscaping = false;
      let inQuotes = false;
      let extensionName;
      let paramName;
      let start = -1;
      let code = -1;
      let end = -1;
      let i = 0;
      for (; i < header.length; i++) {
        code = header.charCodeAt(i);
        if (extensionName === void 0) {
          if (end === -1 && tokenChars[code] === 1) {
            if (start === -1) start = i;
          } else if (i !== 0 && (code === 32 || code === 9)) {
            if (end === -1 && start !== -1) end = i;
          } else if (code === 59 || code === 44) {
            if (start === -1) {
              throw new SyntaxError(`Unexpected character at index ${i}`);
            }
            if (end === -1) end = i;
            const name = header.slice(start, end);
            if (code === 44) {
              push(offers, name, params);
              params = /* @__PURE__ */ Object.create(null);
            } else {
              extensionName = name;
            }
            start = end = -1;
          } else {
            throw new SyntaxError(`Unexpected character at index ${i}`);
          }
        } else if (paramName === void 0) {
          if (end === -1 && tokenChars[code] === 1) {
            if (start === -1) start = i;
          } else if (code === 32 || code === 9) {
            if (end === -1 && start !== -1) end = i;
          } else if (code === 59 || code === 44) {
            if (start === -1) {
              throw new SyntaxError(`Unexpected character at index ${i}`);
            }
            if (end === -1) end = i;
            push(params, header.slice(start, end), true);
            if (code === 44) {
              push(offers, extensionName, params);
              params = /* @__PURE__ */ Object.create(null);
              extensionName = void 0;
            }
            start = end = -1;
          } else if (code === 61 && start !== -1 && end === -1) {
            paramName = header.slice(start, i);
            start = end = -1;
          } else {
            throw new SyntaxError(`Unexpected character at index ${i}`);
          }
        } else {
          if (isEscaping) {
            if (tokenChars[code] !== 1) {
              throw new SyntaxError(`Unexpected character at index ${i}`);
            }
            if (start === -1) start = i;
            else if (!mustUnescape) mustUnescape = true;
            isEscaping = false;
          } else if (inQuotes) {
            if (tokenChars[code] === 1) {
              if (start === -1) start = i;
            } else if (code === 34 && start !== -1) {
              inQuotes = false;
              end = i;
            } else if (code === 92) {
              isEscaping = true;
            } else {
              throw new SyntaxError(`Unexpected character at index ${i}`);
            }
          } else if (code === 34 && header.charCodeAt(i - 1) === 61) {
            inQuotes = true;
          } else if (end === -1 && tokenChars[code] === 1) {
            if (start === -1) start = i;
          } else if (start !== -1 && (code === 32 || code === 9)) {
            if (end === -1) end = i;
          } else if (code === 59 || code === 44) {
            if (start === -1) {
              throw new SyntaxError(`Unexpected character at index ${i}`);
            }
            if (end === -1) end = i;
            let value = header.slice(start, end);
            if (mustUnescape) {
              value = value.replace(/\\/g, "");
              mustUnescape = false;
            }
            push(params, paramName, value);
            if (code === 44) {
              push(offers, extensionName, params);
              params = /* @__PURE__ */ Object.create(null);
              extensionName = void 0;
            }
            paramName = void 0;
            start = end = -1;
          } else {
            throw new SyntaxError(`Unexpected character at index ${i}`);
          }
        }
      }
      if (start === -1 || inQuotes || code === 32 || code === 9) {
        throw new SyntaxError("Unexpected end of input");
      }
      if (end === -1) end = i;
      const token = header.slice(start, end);
      if (extensionName === void 0) {
        push(offers, token, params);
      } else {
        if (paramName === void 0) {
          push(params, token, true);
        } else if (mustUnescape) {
          push(params, paramName, token.replace(/\\/g, ""));
        } else {
          push(params, paramName, token);
        }
        push(offers, extensionName, params);
      }
      return offers;
    }
    function format(extensions) {
      return Object.keys(extensions).map((extension2) => {
        let configurations = extensions[extension2];
        if (!Array.isArray(configurations)) configurations = [configurations];
        return configurations.map((params) => {
          return [extension2].concat(
            Object.keys(params).map((k) => {
              let values = params[k];
              if (!Array.isArray(values)) values = [values];
              return values.map((v) => v === true ? k : `${k}=${v}`).join("; ");
            })
          ).join("; ");
        }).join(", ");
      }).join(", ");
    }
    module.exports = { format, parse };
  }
});

// E:/Work/apps/AntiFan/node_modules/ws/lib/websocket.js
var require_websocket = __commonJS({
  "E:/Work/apps/AntiFan/node_modules/ws/lib/websocket.js"(exports, module) {
    "use strict";
    var EventEmitter = __require("events");
    var https = __require("https");
    var http2 = __require("http");
    var net = __require("net");
    var querystring = __require("querystring");
    var tls = __require("tls");
    var { randomBytes: randomBytes3, createHash } = __require("crypto");
    var { Duplex, Readable } = __require("stream");
    var { URL: URL2 } = __require("url");
    var PerMessageDeflate2 = require_permessage_deflate();
    var Receiver2 = require_receiver();
    var Sender2 = require_sender();
    var { isBlob } = require_validation();
    var {
      BINARY_TYPES,
      CLOSE_TIMEOUT,
      EMPTY_BUFFER,
      GUID,
      kForOnEventAttribute,
      kListener,
      kStatusCode,
      kWebSocket,
      NOOP
    } = require_constants();
    var {
      EventTarget: { addEventListener, removeEventListener }
    } = require_event_target();
    var { format, parse } = require_extension();
    var { toBuffer } = require_buffer_util();
    var kAborted = /* @__PURE__ */ Symbol("kAborted");
    var protocolVersions = [8, 13];
    var readyStates = ["CONNECTING", "OPEN", "CLOSING", "CLOSED"];
    var subprotocolRegex = /^[!#$%&'*+\-.0-9A-Z^_`|a-z~]+$/;
    var WebSocket2 = class _WebSocket extends EventEmitter {
      /**
       * Create a new `WebSocket`.
       *
       * @param {(String|URL)} address The URL to which to connect
       * @param {(String|String[])} [protocols] The subprotocols
       * @param {Object} [options] Connection options
       */
      constructor(address, protocols, options) {
        super();
        this._binaryType = BINARY_TYPES[0];
        this._closeCode = 1006;
        this._closeFrameReceived = false;
        this._closeFrameSent = false;
        this._closeMessage = EMPTY_BUFFER;
        this._closeTimer = null;
        this._errorEmitted = false;
        this._extensions = {};
        this._paused = false;
        this._protocol = "";
        this._readyState = _WebSocket.CONNECTING;
        this._receiver = null;
        this._sender = null;
        this._socket = null;
        if (address !== null) {
          this._bufferedAmount = 0;
          this._isServer = false;
          this._redirects = 0;
          if (protocols === void 0) {
            if (!options || options.protocols === void 0) {
              protocols = [];
            } else if (Array.isArray(options.protocols)) {
              protocols = options.protocols;
            } else {
              protocols = [options.protocols];
            }
          } else if (!Array.isArray(protocols)) {
            if (typeof protocols === "object" && protocols !== null) {
              options = protocols;
              if (options.protocols === void 0) {
                protocols = [];
              } else if (Array.isArray(options.protocols)) {
                protocols = options.protocols;
              } else {
                protocols = [options.protocols];
              }
            } else {
              protocols = [protocols];
            }
          }
          initAsClient(this, address, protocols, options);
        } else {
          this._autoPong = options.autoPong;
          this._closeTimeout = options.closeTimeout;
          this._isServer = true;
        }
      }
      /**
       * For historical reasons, the custom "nodebuffer" type is used by the default
       * instead of "blob".
       *
       * @type {String}
       */
      get binaryType() {
        return this._binaryType;
      }
      set binaryType(type) {
        if (!BINARY_TYPES.includes(type)) return;
        this._binaryType = type;
        if (this._receiver) this._receiver._binaryType = type;
      }
      /**
       * @type {Number}
       */
      get bufferedAmount() {
        if (!this._socket) return this._bufferedAmount;
        return this._socket._writableState.length + this._sender._bufferedBytes;
      }
      /**
       * @type {String}
       */
      get extensions() {
        return Object.keys(this._extensions).join();
      }
      /**
       * @type {Boolean}
       */
      get isPaused() {
        return this._paused;
      }
      /**
       * @type {Function}
       */
      /* istanbul ignore next */
      get onclose() {
        return null;
      }
      /**
       * @type {Function}
       */
      /* istanbul ignore next */
      get onerror() {
        return null;
      }
      /**
       * @type {Function}
       */
      /* istanbul ignore next */
      get onopen() {
        return null;
      }
      /**
       * @type {Function}
       */
      /* istanbul ignore next */
      get onmessage() {
        return null;
      }
      /**
       * @type {String}
       */
      get protocol() {
        return this._protocol;
      }
      /**
       * @type {Number}
       */
      get readyState() {
        return this._readyState;
      }
      /**
       * @type {String}
       */
      get url() {
        return this._url;
      }
      /**
       * Set up the socket and the internal resources.
       *
       * @param {Duplex} socket The network socket between the server and client
       * @param {Buffer} head The first packet of the upgraded stream
       * @param {Object} options Options object
       * @param {Boolean} [options.allowSynchronousEvents=false] Specifies whether
       *     any of the `'message'`, `'ping'`, and `'pong'` events can be emitted
       *     multiple times in the same tick
       * @param {Function} [options.generateMask] The function used to generate the
       *     masking key
       * @param {Number} [options.maxBufferedChunks=0] The maximum number of
       *     buffered data chunks
       * @param {Number} [options.maxFragments=0] The maximum number of message
       *     fragments
       * @param {Number} [options.maxPayload=0] The maximum allowed message size
       * @param {Boolean} [options.skipUTF8Validation=false] Specifies whether or
       *     not to skip UTF-8 validation for text and close messages
       * @private
       */
      setSocket(socket, head, options) {
        const receiver = new Receiver2({
          allowSynchronousEvents: options.allowSynchronousEvents,
          binaryType: this.binaryType,
          extensions: this._extensions,
          isServer: this._isServer,
          maxBufferedChunks: options.maxBufferedChunks,
          maxFragments: options.maxFragments,
          maxPayload: options.maxPayload,
          skipUTF8Validation: options.skipUTF8Validation
        });
        const sender = new Sender2(socket, this._extensions, options.generateMask);
        this._receiver = receiver;
        this._sender = sender;
        this._socket = socket;
        receiver[kWebSocket] = this;
        sender[kWebSocket] = this;
        socket[kWebSocket] = this;
        receiver.on("conclude", receiverOnConclude);
        receiver.on("drain", receiverOnDrain);
        receiver.on("error", receiverOnError);
        receiver.on("message", receiverOnMessage);
        receiver.on("ping", receiverOnPing);
        receiver.on("pong", receiverOnPong);
        sender.onerror = senderOnError;
        if (socket.setTimeout) socket.setTimeout(0);
        if (socket.setNoDelay) socket.setNoDelay();
        if (head.length > 0) socket.unshift(head);
        socket.on("close", socketOnClose);
        socket.on("data", socketOnData);
        socket.on("end", socketOnEnd);
        socket.on("error", socketOnError);
        this._readyState = _WebSocket.OPEN;
        this.emit("open");
      }
      /**
       * Emit the `'close'` event.
       *
       * @private
       */
      emitClose() {
        if (!this._socket) {
          this._readyState = _WebSocket.CLOSED;
          this.emit("close", this._closeCode, this._closeMessage);
          return;
        }
        if (this._extensions[PerMessageDeflate2.extensionName]) {
          this._extensions[PerMessageDeflate2.extensionName].cleanup();
        }
        this._receiver.removeAllListeners();
        this._readyState = _WebSocket.CLOSED;
        this.emit("close", this._closeCode, this._closeMessage);
      }
      /**
       * Start a closing handshake.
       *
       *          +----------+   +-----------+   +----------+
       *     - - -|ws.close()|-->|close frame|-->|ws.close()|- - -
       *    |     +----------+   +-----------+   +----------+     |
       *          +----------+   +-----------+         |
       * CLOSING  |ws.close()|<--|close frame|<--+-----+       CLOSING
       *          +----------+   +-----------+   |
       *    |           |                        |   +---+        |
       *                +------------------------+-->|fin| - - - -
       *    |         +---+                      |   +---+
       *     - - - - -|fin|<---------------------+
       *              +---+
       *
       * @param {Number} [code] Status code explaining why the connection is closing
       * @param {(String|Buffer)} [data] The reason why the connection is
       *     closing
       * @public
       */
      close(code, data) {
        if (this.readyState === _WebSocket.CLOSED) return;
        if (this.readyState === _WebSocket.CONNECTING) {
          const msg = "WebSocket was closed before the connection was established";
          abortHandshake(this, this._req, msg);
          return;
        }
        if (this.readyState === _WebSocket.CLOSING) {
          if (this._closeFrameSent && (this._closeFrameReceived || this._receiver._writableState.errorEmitted)) {
            this._socket.end();
          }
          return;
        }
        this._sender.close(code, data, !this._isServer, (err) => {
          if (err) return;
          this._closeFrameSent = true;
          if (this._closeFrameReceived || this._receiver._writableState.errorEmitted) {
            this._socket.end();
          }
        });
        this._readyState = _WebSocket.CLOSING;
        setCloseTimer(this);
      }
      /**
       * Pause the socket.
       *
       * @public
       */
      pause() {
        if (this.readyState === _WebSocket.CONNECTING || this.readyState === _WebSocket.CLOSED) {
          return;
        }
        this._paused = true;
        this._socket.pause();
      }
      /**
       * Send a ping.
       *
       * @param {*} [data] The data to send
       * @param {Boolean} [mask] Indicates whether or not to mask `data`
       * @param {Function} [cb] Callback which is executed when the ping is sent
       * @public
       */
      ping(data, mask, cb) {
        if (this.readyState === _WebSocket.CONNECTING) {
          throw new Error("WebSocket is not open: readyState 0 (CONNECTING)");
        }
        if (typeof data === "function") {
          cb = data;
          data = mask = void 0;
        } else if (typeof mask === "function") {
          cb = mask;
          mask = void 0;
        }
        if (typeof data === "number") data = data.toString();
        if (this.readyState !== _WebSocket.OPEN) {
          sendAfterClose(this, data, cb);
          return;
        }
        if (mask === void 0) mask = !this._isServer;
        this._sender.ping(data || EMPTY_BUFFER, mask, cb);
      }
      /**
       * Send a pong.
       *
       * @param {*} [data] The data to send
       * @param {Boolean} [mask] Indicates whether or not to mask `data`
       * @param {Function} [cb] Callback which is executed when the pong is sent
       * @public
       */
      pong(data, mask, cb) {
        if (this.readyState === _WebSocket.CONNECTING) {
          throw new Error("WebSocket is not open: readyState 0 (CONNECTING)");
        }
        if (typeof data === "function") {
          cb = data;
          data = mask = void 0;
        } else if (typeof mask === "function") {
          cb = mask;
          mask = void 0;
        }
        if (typeof data === "number") data = data.toString();
        if (this.readyState !== _WebSocket.OPEN) {
          sendAfterClose(this, data, cb);
          return;
        }
        if (mask === void 0) mask = !this._isServer;
        this._sender.pong(data || EMPTY_BUFFER, mask, cb);
      }
      /**
       * Resume the socket.
       *
       * @public
       */
      resume() {
        if (this.readyState === _WebSocket.CONNECTING || this.readyState === _WebSocket.CLOSED) {
          return;
        }
        this._paused = false;
        if (!this._receiver._writableState.needDrain) this._socket.resume();
      }
      /**
       * Send a data message.
       *
       * @param {*} data The message to send
       * @param {Object} [options] Options object
       * @param {Boolean} [options.binary] Specifies whether `data` is binary or
       *     text
       * @param {Boolean} [options.compress] Specifies whether or not to compress
       *     `data`
       * @param {Boolean} [options.fin=true] Specifies whether the fragment is the
       *     last one
       * @param {Boolean} [options.mask] Specifies whether or not to mask `data`
       * @param {Function} [cb] Callback which is executed when data is written out
       * @public
       */
      send(data, options, cb) {
        if (this.readyState === _WebSocket.CONNECTING) {
          throw new Error("WebSocket is not open: readyState 0 (CONNECTING)");
        }
        if (typeof options === "function") {
          cb = options;
          options = {};
        }
        if (typeof data === "number") data = data.toString();
        if (this.readyState !== _WebSocket.OPEN) {
          sendAfterClose(this, data, cb);
          return;
        }
        const opts = {
          binary: typeof data !== "string",
          mask: !this._isServer,
          compress: true,
          fin: true,
          ...options
        };
        if (!this._extensions[PerMessageDeflate2.extensionName]) {
          opts.compress = false;
        }
        this._sender.send(data || EMPTY_BUFFER, opts, cb);
      }
      /**
       * Forcibly close the connection.
       *
       * @public
       */
      terminate() {
        if (this.readyState === _WebSocket.CLOSED) return;
        if (this.readyState === _WebSocket.CONNECTING) {
          const msg = "WebSocket was closed before the connection was established";
          abortHandshake(this, this._req, msg);
          return;
        }
        if (this._socket) {
          this._readyState = _WebSocket.CLOSING;
          this._socket.destroy();
        }
      }
    };
    Object.defineProperty(WebSocket2, "CONNECTING", {
      enumerable: true,
      value: readyStates.indexOf("CONNECTING")
    });
    Object.defineProperty(WebSocket2.prototype, "CONNECTING", {
      enumerable: true,
      value: readyStates.indexOf("CONNECTING")
    });
    Object.defineProperty(WebSocket2, "OPEN", {
      enumerable: true,
      value: readyStates.indexOf("OPEN")
    });
    Object.defineProperty(WebSocket2.prototype, "OPEN", {
      enumerable: true,
      value: readyStates.indexOf("OPEN")
    });
    Object.defineProperty(WebSocket2, "CLOSING", {
      enumerable: true,
      value: readyStates.indexOf("CLOSING")
    });
    Object.defineProperty(WebSocket2.prototype, "CLOSING", {
      enumerable: true,
      value: readyStates.indexOf("CLOSING")
    });
    Object.defineProperty(WebSocket2, "CLOSED", {
      enumerable: true,
      value: readyStates.indexOf("CLOSED")
    });
    Object.defineProperty(WebSocket2.prototype, "CLOSED", {
      enumerable: true,
      value: readyStates.indexOf("CLOSED")
    });
    [
      "binaryType",
      "bufferedAmount",
      "extensions",
      "isPaused",
      "protocol",
      "readyState",
      "url"
    ].forEach((property) => {
      Object.defineProperty(WebSocket2.prototype, property, { enumerable: true });
    });
    ["open", "error", "close", "message"].forEach((method) => {
      Object.defineProperty(WebSocket2.prototype, `on${method}`, {
        enumerable: true,
        get() {
          for (const listener of this.listeners(method)) {
            if (listener[kForOnEventAttribute]) return listener[kListener];
          }
          return null;
        },
        set(handler) {
          for (const listener of this.listeners(method)) {
            if (listener[kForOnEventAttribute]) {
              this.removeListener(method, listener);
              break;
            }
          }
          if (typeof handler !== "function") return;
          this.addEventListener(method, handler, {
            [kForOnEventAttribute]: true
          });
        }
      });
    });
    WebSocket2.prototype.addEventListener = addEventListener;
    WebSocket2.prototype.removeEventListener = removeEventListener;
    module.exports = WebSocket2;
    function initAsClient(websocket, address, protocols, options) {
      const opts = {
        allowSynchronousEvents: true,
        autoPong: true,
        closeTimeout: CLOSE_TIMEOUT,
        protocolVersion: protocolVersions[1],
        maxBufferedChunks: 256 * 1024,
        maxFragments: 16 * 1024,
        maxPayload: 100 * 1024 * 1024,
        skipUTF8Validation: false,
        perMessageDeflate: true,
        followRedirects: false,
        maxRedirects: 10,
        ...options,
        socketPath: void 0,
        hostname: void 0,
        protocol: void 0,
        protocols: void 0,
        timeout: void 0,
        method: "GET",
        host: void 0,
        path: void 0,
        port: void 0
      };
      websocket._autoPong = opts.autoPong;
      websocket._closeTimeout = opts.closeTimeout;
      if (!protocolVersions.includes(opts.protocolVersion)) {
        throw new RangeError(
          `Unsupported protocol version: ${opts.protocolVersion} (supported versions: ${protocolVersions.join(", ")})`
        );
      }
      let parsedUrl;
      if (address instanceof URL2) {
        parsedUrl = address;
      } else {
        try {
          parsedUrl = new URL2(address);
        } catch {
          throw new SyntaxError(`Invalid URL: ${address}`);
        }
      }
      if (parsedUrl.protocol === "http:" || parsedUrl.protocol === "https:") {
        parsedUrl = new URL2(parsedUrl);
        parsedUrl.protocol = parsedUrl.protocol === "http:" ? "ws:" : "wss:";
      }
      websocket._url = parsedUrl.href;
      const isSecure = parsedUrl.protocol === "wss:";
      const isIpcUrl = parsedUrl.protocol === "ws+unix:";
      let invalidUrlMessage;
      if (parsedUrl.protocol !== "ws:" && !isSecure && !isIpcUrl) {
        invalidUrlMessage = `The URL's protocol must be one of "ws:", "wss:", "http:", "https:", or "ws+unix:"`;
      } else if (isIpcUrl && !parsedUrl.pathname) {
        invalidUrlMessage = "The URL's pathname is empty";
      } else if (parsedUrl.hash) {
        invalidUrlMessage = "The URL contains a fragment identifier";
      }
      if (invalidUrlMessage) {
        const err = new SyntaxError(invalidUrlMessage);
        if (websocket._redirects === 0) {
          throw err;
        } else {
          emitErrorAndClose(websocket, err);
          return;
        }
      }
      const defaultPort = isSecure ? 443 : 80;
      const key = randomBytes3(16).toString("base64");
      const request2 = isSecure ? https.request : http2.request;
      const protocolSet = /* @__PURE__ */ new Set();
      let perMessageDeflate;
      opts.createConnection = opts.createConnection || (isSecure ? tlsConnect : netConnect);
      opts.defaultPort = opts.defaultPort || defaultPort;
      opts.port = parsedUrl.port || defaultPort;
      opts.host = parsedUrl.hostname.startsWith("[") ? parsedUrl.hostname.slice(1, -1) : parsedUrl.hostname;
      opts.headers = {
        ...opts.headers,
        "Sec-WebSocket-Version": opts.protocolVersion,
        "Sec-WebSocket-Key": key,
        Connection: "Upgrade",
        Upgrade: "websocket"
      };
      opts.path = parsedUrl.pathname + parsedUrl.search;
      opts.timeout = opts.handshakeTimeout;
      if (opts.perMessageDeflate) {
        perMessageDeflate = new PerMessageDeflate2({
          ...opts.perMessageDeflate,
          isServer: false,
          maxPayload: opts.maxPayload
        });
        opts.headers["Sec-WebSocket-Extensions"] = format({
          [PerMessageDeflate2.extensionName]: perMessageDeflate.offer()
        });
      }
      if (protocols.length) {
        for (const protocol of protocols) {
          if (typeof protocol !== "string" || !subprotocolRegex.test(protocol) || protocolSet.has(protocol)) {
            throw new SyntaxError(
              "An invalid or duplicated subprotocol was specified"
            );
          }
          protocolSet.add(protocol);
        }
        opts.headers["Sec-WebSocket-Protocol"] = protocols.join(",");
      }
      if (opts.origin) {
        if (opts.protocolVersion < 13) {
          opts.headers["Sec-WebSocket-Origin"] = opts.origin;
        } else {
          opts.headers.Origin = opts.origin;
        }
      }
      if (parsedUrl.username || parsedUrl.password) {
        const username = querystring.unescape(parsedUrl.username);
        const password = querystring.unescape(parsedUrl.password);
        opts.auth = `${username}:${password}`;
      }
      if (isIpcUrl) {
        const i = opts.path.indexOf(":");
        if (i === -1) {
          opts.socketPath = opts.path;
          opts.path = "";
        } else {
          opts.socketPath = opts.path.slice(0, i);
          opts.path = opts.path.slice(i + 1);
        }
      }
      let req;
      if (opts.followRedirects) {
        if (websocket._redirects === 0) {
          websocket._originalIpc = isIpcUrl;
          websocket._originalSecure = isSecure;
          websocket._originalHostOrSocketPath = isIpcUrl ? opts.socketPath : parsedUrl.host;
          const headers = options && options.headers;
          options = { ...options, headers: {} };
          if (headers) {
            for (const [key2, value] of Object.entries(headers)) {
              options.headers[key2.toLowerCase()] = value;
            }
          }
        } else if (websocket.listenerCount("redirect") === 0) {
          const isSameHost = isIpcUrl ? websocket._originalIpc ? opts.socketPath === websocket._originalHostOrSocketPath : false : websocket._originalIpc ? false : parsedUrl.host === websocket._originalHostOrSocketPath;
          if (!isSameHost || websocket._originalSecure && !isSecure) {
            delete opts.headers.authorization;
            delete opts.headers.cookie;
            if (!isSameHost) delete opts.headers.host;
            opts.auth = void 0;
          }
        }
        if (opts.auth && !options.headers.authorization) {
          options.headers.authorization = "Basic " + Buffer.from(opts.auth).toString("base64");
        }
        req = websocket._req = request2(opts);
        if (websocket._redirects) {
          websocket.emit("redirect", websocket.url, req);
        }
      } else {
        req = websocket._req = request2(opts);
      }
      if (opts.timeout) {
        req.on("timeout", () => {
          abortHandshake(websocket, req, "Opening handshake has timed out");
        });
      }
      req.on("error", (err) => {
        if (req === null || req[kAborted]) return;
        req = websocket._req = null;
        emitErrorAndClose(websocket, err);
      });
      req.on("response", (res) => {
        const location = res.headers.location;
        const statusCode = res.statusCode;
        if (location && opts.followRedirects && statusCode >= 300 && statusCode < 400) {
          if (++websocket._redirects > opts.maxRedirects) {
            abortHandshake(websocket, req, "Maximum redirects exceeded");
            return;
          }
          req.abort();
          let addr;
          try {
            addr = new URL2(location, address);
          } catch (e) {
            const err = new SyntaxError(`Invalid URL: ${location}`);
            emitErrorAndClose(websocket, err);
            return;
          }
          initAsClient(websocket, addr, protocols, options);
        } else if (!websocket.emit("unexpected-response", req, res)) {
          abortHandshake(
            websocket,
            req,
            `Unexpected server response: ${res.statusCode}`
          );
        }
      });
      req.on("upgrade", (res, socket, head) => {
        websocket.emit("upgrade", res);
        if (websocket.readyState !== WebSocket2.CONNECTING) return;
        req = websocket._req = null;
        const upgrade = res.headers.upgrade;
        if (upgrade === void 0 || upgrade.toLowerCase() !== "websocket") {
          abortHandshake(websocket, socket, "Invalid Upgrade header");
          return;
        }
        const digest = createHash("sha1").update(key + GUID).digest("base64");
        if (res.headers["sec-websocket-accept"] !== digest) {
          abortHandshake(websocket, socket, "Invalid Sec-WebSocket-Accept header");
          return;
        }
        const serverProt = res.headers["sec-websocket-protocol"];
        let protError;
        if (serverProt !== void 0) {
          if (!protocolSet.size) {
            protError = "Server sent a subprotocol but none was requested";
          } else if (!protocolSet.has(serverProt)) {
            protError = "Server sent an invalid subprotocol";
          }
        } else if (protocolSet.size) {
          protError = "Server sent no subprotocol";
        }
        if (protError) {
          abortHandshake(websocket, socket, protError);
          return;
        }
        if (serverProt) websocket._protocol = serverProt;
        const secWebSocketExtensions = res.headers["sec-websocket-extensions"];
        if (secWebSocketExtensions !== void 0) {
          if (!perMessageDeflate) {
            const message = "Server sent a Sec-WebSocket-Extensions header but no extension was requested";
            abortHandshake(websocket, socket, message);
            return;
          }
          let extensions;
          try {
            extensions = parse(secWebSocketExtensions);
          } catch (err) {
            const message = "Invalid Sec-WebSocket-Extensions header";
            abortHandshake(websocket, socket, message);
            return;
          }
          const extensionNames = Object.keys(extensions);
          if (extensionNames.length !== 1 || extensionNames[0] !== PerMessageDeflate2.extensionName) {
            const message = "Server indicated an extension that was not requested";
            abortHandshake(websocket, socket, message);
            return;
          }
          try {
            perMessageDeflate.accept(extensions[PerMessageDeflate2.extensionName]);
          } catch (err) {
            const message = "Invalid Sec-WebSocket-Extensions header";
            abortHandshake(websocket, socket, message);
            return;
          }
          websocket._extensions[PerMessageDeflate2.extensionName] = perMessageDeflate;
        }
        websocket.setSocket(socket, head, {
          allowSynchronousEvents: opts.allowSynchronousEvents,
          generateMask: opts.generateMask,
          maxBufferedChunks: opts.maxBufferedChunks,
          maxFragments: opts.maxFragments,
          maxPayload: opts.maxPayload,
          skipUTF8Validation: opts.skipUTF8Validation
        });
      });
      if (opts.finishRequest) {
        opts.finishRequest(req, websocket);
      } else {
        req.end();
      }
    }
    function emitErrorAndClose(websocket, err) {
      websocket._readyState = WebSocket2.CLOSING;
      websocket._errorEmitted = true;
      websocket.emit("error", err);
      websocket.emitClose();
    }
    function netConnect(options) {
      options.path = options.socketPath;
      return net.connect(options);
    }
    function tlsConnect(options) {
      options.path = void 0;
      if (!options.servername && options.servername !== "") {
        options.servername = net.isIP(options.host) ? "" : options.host;
      }
      return tls.connect(options);
    }
    function abortHandshake(websocket, stream, message) {
      websocket._readyState = WebSocket2.CLOSING;
      const err = new Error(message);
      Error.captureStackTrace(err, abortHandshake);
      if (stream.setHeader) {
        stream[kAborted] = true;
        stream.abort();
        if (stream.socket && !stream.socket.destroyed) {
          stream.socket.destroy();
        }
        process.nextTick(emitErrorAndClose, websocket, err);
      } else {
        stream.destroy(err);
        stream.once("error", websocket.emit.bind(websocket, "error"));
        stream.once("close", websocket.emitClose.bind(websocket));
      }
    }
    function sendAfterClose(websocket, data, cb) {
      if (data) {
        const length = isBlob(data) ? data.size : toBuffer(data).length;
        if (websocket._socket) websocket._sender._bufferedBytes += length;
        else websocket._bufferedAmount += length;
      }
      if (cb) {
        const err = new Error(
          `WebSocket is not open: readyState ${websocket.readyState} (${readyStates[websocket.readyState]})`
        );
        process.nextTick(cb, err);
      }
    }
    function receiverOnConclude(code, reason) {
      const websocket = this[kWebSocket];
      websocket._closeFrameReceived = true;
      websocket._closeCode = code;
      if (reason.length === 0) {
        websocket._closeMessage = EMPTY_BUFFER;
      } else {
        websocket._closeMessage = Buffer.allocUnsafeSlow(reason.length);
        websocket._closeMessage.set(reason);
      }
      if (websocket._socket[kWebSocket] === void 0) return;
      websocket._socket.removeListener("data", socketOnData);
      process.nextTick(resume, websocket._socket);
      if (code === 1005) websocket.close();
      else websocket.close(code, reason);
    }
    function receiverOnDrain() {
      const websocket = this[kWebSocket];
      if (!websocket.isPaused) websocket._socket.resume();
    }
    function receiverOnError(err) {
      const websocket = this[kWebSocket];
      if (websocket._socket[kWebSocket] !== void 0) {
        websocket._socket.removeListener("data", socketOnData);
        process.nextTick(resume, websocket._socket);
        websocket.close(err[kStatusCode]);
      }
      if (!websocket._errorEmitted) {
        websocket._errorEmitted = true;
        websocket.emit("error", err);
      }
    }
    function receiverOnFinish() {
      this[kWebSocket].emitClose();
    }
    function receiverOnMessage(data, isBinary) {
      this[kWebSocket].emit("message", data, isBinary);
    }
    function receiverOnPing(data) {
      const websocket = this[kWebSocket];
      if (websocket._autoPong) websocket.pong(data, !this._isServer, NOOP);
      websocket.emit("ping", data);
    }
    function receiverOnPong(data) {
      this[kWebSocket].emit("pong", data);
    }
    function resume(stream) {
      stream.resume();
    }
    function senderOnError(err) {
      const websocket = this[kWebSocket];
      if (websocket.readyState === WebSocket2.CLOSED) return;
      if (websocket.readyState === WebSocket2.OPEN) {
        websocket._readyState = WebSocket2.CLOSING;
        setCloseTimer(websocket);
      }
      this._socket.end();
      if (!websocket._errorEmitted) {
        websocket._errorEmitted = true;
        websocket.emit("error", err);
      }
    }
    function setCloseTimer(websocket) {
      websocket._closeTimer = setTimeout(
        websocket._socket.destroy.bind(websocket._socket),
        websocket._closeTimeout
      );
    }
    function socketOnClose() {
      const websocket = this[kWebSocket];
      this.removeListener("close", socketOnClose);
      this.removeListener("data", socketOnData);
      this.removeListener("end", socketOnEnd);
      websocket._readyState = WebSocket2.CLOSING;
      if (!this._readableState.endEmitted && !websocket._closeFrameReceived && !websocket._receiver._writableState.errorEmitted && this._readableState.length !== 0) {
        const chunk = this.read(this._readableState.length);
        websocket._receiver.write(chunk);
      }
      websocket._receiver.end();
      this[kWebSocket] = void 0;
      clearTimeout(websocket._closeTimer);
      if (websocket._receiver._writableState.finished || websocket._receiver._writableState.errorEmitted) {
        websocket.emitClose();
      } else {
        websocket._receiver.on("error", receiverOnFinish);
        websocket._receiver.on("finish", receiverOnFinish);
      }
    }
    function socketOnData(chunk) {
      if (!this[kWebSocket]._receiver.write(chunk)) {
        this.pause();
      }
    }
    function socketOnEnd() {
      const websocket = this[kWebSocket];
      websocket._readyState = WebSocket2.CLOSING;
      websocket._receiver.end();
      this.end();
    }
    function socketOnError() {
      const websocket = this[kWebSocket];
      this.removeListener("error", socketOnError);
      this.on("error", NOOP);
      if (websocket) {
        websocket._readyState = WebSocket2.CLOSING;
        this.destroy();
      }
    }
  }
});

// E:/Work/apps/AntiFan/node_modules/ws/lib/stream.js
var require_stream = __commonJS({
  "E:/Work/apps/AntiFan/node_modules/ws/lib/stream.js"(exports, module) {
    "use strict";
    var WebSocket2 = require_websocket();
    var { Duplex } = __require("stream");
    function emitClose(stream) {
      stream.emit("close");
    }
    function duplexOnEnd() {
      if (!this.destroyed && this._writableState.finished) {
        this.destroy();
      }
    }
    function duplexOnError(err) {
      this.removeListener("error", duplexOnError);
      this.destroy();
      if (this.listenerCount("error") === 0) {
        this.emit("error", err);
      }
    }
    function createWebSocketStream2(ws, options) {
      let terminateOnDestroy = true;
      const duplex = new Duplex({
        ...options,
        autoDestroy: false,
        emitClose: false,
        objectMode: false,
        writableObjectMode: false
      });
      ws.on("message", function message(msg, isBinary) {
        const data = !isBinary && duplex._readableState.objectMode ? msg.toString() : msg;
        if (!duplex.push(data)) ws.pause();
      });
      ws.once("error", function error(err) {
        if (duplex.destroyed) return;
        terminateOnDestroy = false;
        duplex.destroy(err);
      });
      ws.once("close", function close() {
        if (duplex.destroyed) return;
        duplex.push(null);
      });
      duplex._destroy = function(err, callback) {
        if (ws.readyState === ws.CLOSED) {
          callback(err);
          process.nextTick(emitClose, duplex);
          return;
        }
        let called = false;
        ws.once("error", function error(err2) {
          called = true;
          callback(err2);
        });
        ws.once("close", function close() {
          if (!called) callback(err);
          process.nextTick(emitClose, duplex);
        });
        if (terminateOnDestroy) ws.terminate();
      };
      duplex._final = function(callback) {
        if (ws.readyState === ws.CONNECTING) {
          ws.once("open", function open() {
            duplex._final(callback);
          });
          return;
        }
        if (ws._socket === null) return;
        if (ws._socket._writableState.finished) {
          callback();
          if (duplex._readableState.endEmitted) duplex.destroy();
        } else {
          ws._socket.once("finish", function finish() {
            callback();
          });
          ws.close();
        }
      };
      duplex._read = function() {
        if (ws.isPaused) ws.resume();
      };
      duplex._write = function(chunk, encoding, callback) {
        if (ws.readyState === ws.CONNECTING) {
          ws.once("open", function open() {
            duplex._write(chunk, encoding, callback);
          });
          return;
        }
        ws.send(chunk, callback);
      };
      duplex.on("end", duplexOnEnd);
      duplex.on("error", duplexOnError);
      return duplex;
    }
    module.exports = createWebSocketStream2;
  }
});

// E:/Work/apps/AntiFan/node_modules/ws/lib/subprotocol.js
var require_subprotocol = __commonJS({
  "E:/Work/apps/AntiFan/node_modules/ws/lib/subprotocol.js"(exports, module) {
    "use strict";
    var { tokenChars } = require_validation();
    function parse(header) {
      const protocols = /* @__PURE__ */ new Set();
      let start = -1;
      let end = -1;
      let i = 0;
      for (i; i < header.length; i++) {
        const code = header.charCodeAt(i);
        if (end === -1 && tokenChars[code] === 1) {
          if (start === -1) start = i;
        } else if (i !== 0 && (code === 32 || code === 9)) {
          if (end === -1 && start !== -1) end = i;
        } else if (code === 44) {
          if (start === -1) {
            throw new SyntaxError(`Unexpected character at index ${i}`);
          }
          if (end === -1) end = i;
          const protocol2 = header.slice(start, end);
          if (protocols.has(protocol2)) {
            throw new SyntaxError(`The "${protocol2}" subprotocol is duplicated`);
          }
          protocols.add(protocol2);
          start = end = -1;
        } else {
          throw new SyntaxError(`Unexpected character at index ${i}`);
        }
      }
      if (start === -1 || end !== -1) {
        throw new SyntaxError("Unexpected end of input");
      }
      const protocol = header.slice(start, i);
      if (protocols.has(protocol)) {
        throw new SyntaxError(`The "${protocol}" subprotocol is duplicated`);
      }
      protocols.add(protocol);
      return protocols;
    }
    module.exports = { parse };
  }
});

// E:/Work/apps/AntiFan/node_modules/ws/lib/websocket-server.js
var require_websocket_server = __commonJS({
  "E:/Work/apps/AntiFan/node_modules/ws/lib/websocket-server.js"(exports, module) {
    "use strict";
    var EventEmitter = __require("events");
    var http2 = __require("http");
    var { Duplex } = __require("stream");
    var { createHash } = __require("crypto");
    var extension2 = require_extension();
    var PerMessageDeflate2 = require_permessage_deflate();
    var subprotocol2 = require_subprotocol();
    var WebSocket2 = require_websocket();
    var { CLOSE_TIMEOUT, GUID, kWebSocket } = require_constants();
    var keyRegex = /^[+/0-9A-Za-z]{22}==$/;
    var RUNNING = 0;
    var CLOSING = 1;
    var CLOSED = 2;
    var WebSocketServer2 = class extends EventEmitter {
      /**
       * Create a `WebSocketServer` instance.
       *
       * @param {Object} options Configuration options
       * @param {Boolean} [options.allowSynchronousEvents=true] Specifies whether
       *     any of the `'message'`, `'ping'`, and `'pong'` events can be emitted
       *     multiple times in the same tick
       * @param {Boolean} [options.autoPong=true] Specifies whether or not to
       *     automatically send a pong in response to a ping
       * @param {Number} [options.backlog=511] The maximum length of the queue of
       *     pending connections
       * @param {Boolean} [options.clientTracking=true] Specifies whether or not to
       *     track clients
       * @param {Number} [options.closeTimeout=30000] Duration in milliseconds to
       *     wait for the closing handshake to finish after `websocket.close()` is
       *     called
       * @param {Function} [options.handleProtocols] A hook to handle protocols
       * @param {String} [options.host] The hostname where to bind the server
       * @param {Number} [options.maxBufferedChunks=262144] The maximum number of
       *     buffered data chunks
       * @param {Number} [options.maxFragments=16384] The maximum number of message
       *     fragments
       * @param {Number} [options.maxPayload=104857600] The maximum allowed message
       *     size
       * @param {Boolean} [options.noServer=false] Enable no server mode
       * @param {String} [options.path] Accept only connections matching this path
       * @param {(Boolean|Object)} [options.perMessageDeflate=false] Enable/disable
       *     permessage-deflate
       * @param {Number} [options.port] The port where to bind the server
       * @param {(http.Server|https.Server)} [options.server] A pre-created HTTP/S
       *     server to use
       * @param {Boolean} [options.skipUTF8Validation=false] Specifies whether or
       *     not to skip UTF-8 validation for text and close messages
       * @param {Function} [options.verifyClient] A hook to reject connections
       * @param {Function} [options.WebSocket=WebSocket] Specifies the `WebSocket`
       *     class to use. It must be the `WebSocket` class or class that extends it
       * @param {Function} [callback] A listener for the `listening` event
       */
      constructor(options, callback) {
        super();
        options = {
          allowSynchronousEvents: true,
          autoPong: true,
          maxBufferedChunks: 256 * 1024,
          maxFragments: 16 * 1024,
          maxPayload: 100 * 1024 * 1024,
          skipUTF8Validation: false,
          perMessageDeflate: false,
          handleProtocols: null,
          clientTracking: true,
          closeTimeout: CLOSE_TIMEOUT,
          verifyClient: null,
          noServer: false,
          backlog: null,
          // use default (511 as implemented in net.js)
          server: null,
          host: null,
          path: null,
          port: null,
          WebSocket: WebSocket2,
          ...options
        };
        if (options.port == null && !options.server && !options.noServer || options.port != null && (options.server || options.noServer) || options.server && options.noServer) {
          throw new TypeError(
            'One and only one of the "port", "server", or "noServer" options must be specified'
          );
        }
        if (options.port != null) {
          this._server = http2.createServer((req, res) => {
            const body = http2.STATUS_CODES[426];
            res.writeHead(426, {
              "Content-Length": body.length,
              "Content-Type": "text/plain"
            });
            res.end(body);
          });
          this._server.listen(
            options.port,
            options.host,
            options.backlog,
            callback
          );
        } else if (options.server) {
          this._server = options.server;
        }
        if (this._server) {
          const emitConnection = this.emit.bind(this, "connection");
          this._removeListeners = addListeners(this._server, {
            listening: this.emit.bind(this, "listening"),
            error: this.emit.bind(this, "error"),
            upgrade: (req, socket, head) => {
              this.handleUpgrade(req, socket, head, emitConnection);
            }
          });
        }
        if (options.perMessageDeflate === true) options.perMessageDeflate = {};
        if (options.clientTracking) {
          this.clients = /* @__PURE__ */ new Set();
          this._shouldEmitClose = false;
        }
        this.options = options;
        this._state = RUNNING;
      }
      /**
       * Returns the bound address, the address family name, and port of the server
       * as reported by the operating system if listening on an IP socket.
       * If the server is listening on a pipe or UNIX domain socket, the name is
       * returned as a string.
       *
       * @return {(Object|String|null)} The address of the server
       * @public
       */
      address() {
        if (this.options.noServer) {
          throw new Error('The server is operating in "noServer" mode');
        }
        if (!this._server) return null;
        return this._server.address();
      }
      /**
       * Stop the server from accepting new connections and emit the `'close'` event
       * when all existing connections are closed.
       *
       * @param {Function} [cb] A one-time listener for the `'close'` event
       * @public
       */
      close(cb) {
        if (this._state === CLOSED) {
          if (cb) {
            this.once("close", () => {
              cb(new Error("The server is not running"));
            });
          }
          process.nextTick(emitClose, this);
          return;
        }
        if (cb) this.once("close", cb);
        if (this._state === CLOSING) return;
        this._state = CLOSING;
        if (this.options.noServer || this.options.server) {
          if (this._server) {
            this._removeListeners();
            this._removeListeners = this._server = null;
          }
          if (this.clients) {
            if (!this.clients.size) {
              process.nextTick(emitClose, this);
            } else {
              this._shouldEmitClose = true;
            }
          } else {
            process.nextTick(emitClose, this);
          }
        } else {
          const server = this._server;
          this._removeListeners();
          this._removeListeners = this._server = null;
          server.close(() => {
            emitClose(this);
          });
        }
      }
      /**
       * See if a given request should be handled by this server instance.
       *
       * @param {http.IncomingMessage} req Request object to inspect
       * @return {Boolean} `true` if the request is valid, else `false`
       * @public
       */
      shouldHandle(req) {
        if (this.options.path) {
          const index = req.url.indexOf("?");
          const pathname = index !== -1 ? req.url.slice(0, index) : req.url;
          if (pathname !== this.options.path) return false;
        }
        return true;
      }
      /**
       * Handle a HTTP Upgrade request.
       *
       * @param {http.IncomingMessage} req The request object
       * @param {Duplex} socket The network socket between the server and client
       * @param {Buffer} head The first packet of the upgraded stream
       * @param {Function} cb Callback
       * @public
       */
      handleUpgrade(req, socket, head, cb) {
        socket.on("error", socketOnError);
        const key = req.headers["sec-websocket-key"];
        const upgrade = req.headers.upgrade;
        const version = +req.headers["sec-websocket-version"];
        if (req.method !== "GET") {
          const message = "Invalid HTTP method";
          abortHandshakeOrEmitwsClientError(this, req, socket, 405, message);
          return;
        }
        if (upgrade === void 0 || upgrade.toLowerCase() !== "websocket") {
          const message = "Invalid Upgrade header";
          abortHandshakeOrEmitwsClientError(this, req, socket, 400, message);
          return;
        }
        if (key === void 0 || !keyRegex.test(key)) {
          const message = "Missing or invalid Sec-WebSocket-Key header";
          abortHandshakeOrEmitwsClientError(this, req, socket, 400, message);
          return;
        }
        if (version !== 13 && version !== 8) {
          const message = "Missing or invalid Sec-WebSocket-Version header";
          abortHandshakeOrEmitwsClientError(this, req, socket, 400, message, {
            "Sec-WebSocket-Version": "13, 8"
          });
          return;
        }
        if (!this.shouldHandle(req)) {
          abortHandshake(socket, 400);
          return;
        }
        const secWebSocketProtocol = req.headers["sec-websocket-protocol"];
        let protocols = /* @__PURE__ */ new Set();
        if (secWebSocketProtocol !== void 0) {
          try {
            protocols = subprotocol2.parse(secWebSocketProtocol);
          } catch (err) {
            const message = "Invalid Sec-WebSocket-Protocol header";
            abortHandshakeOrEmitwsClientError(this, req, socket, 400, message);
            return;
          }
        }
        const secWebSocketExtensions = req.headers["sec-websocket-extensions"];
        const extensions = {};
        if (this.options.perMessageDeflate && secWebSocketExtensions !== void 0) {
          const perMessageDeflate = new PerMessageDeflate2({
            ...this.options.perMessageDeflate,
            isServer: true,
            maxPayload: this.options.maxPayload
          });
          try {
            const offers = extension2.parse(secWebSocketExtensions);
            if (offers[PerMessageDeflate2.extensionName]) {
              perMessageDeflate.accept(offers[PerMessageDeflate2.extensionName]);
              extensions[PerMessageDeflate2.extensionName] = perMessageDeflate;
            }
          } catch (err) {
            const message = "Invalid or unacceptable Sec-WebSocket-Extensions header";
            abortHandshakeOrEmitwsClientError(this, req, socket, 400, message);
            return;
          }
        }
        if (this.options.verifyClient) {
          const info = {
            origin: req.headers[`${version === 8 ? "sec-websocket-origin" : "origin"}`],
            secure: !!(req.socket.authorized || req.socket.encrypted),
            req
          };
          if (this.options.verifyClient.length === 2) {
            this.options.verifyClient(info, (verified, code, message, headers) => {
              if (!verified) {
                return abortHandshake(socket, code || 401, message, headers);
              }
              this.completeUpgrade(
                extensions,
                key,
                protocols,
                req,
                socket,
                head,
                cb
              );
            });
            return;
          }
          if (!this.options.verifyClient(info)) return abortHandshake(socket, 401);
        }
        this.completeUpgrade(extensions, key, protocols, req, socket, head, cb);
      }
      /**
       * Upgrade the connection to WebSocket.
       *
       * @param {Object} extensions The accepted extensions
       * @param {String} key The value of the `Sec-WebSocket-Key` header
       * @param {Set} protocols The subprotocols
       * @param {http.IncomingMessage} req The request object
       * @param {Duplex} socket The network socket between the server and client
       * @param {Buffer} head The first packet of the upgraded stream
       * @param {Function} cb Callback
       * @throws {Error} If called more than once with the same socket
       * @private
       */
      completeUpgrade(extensions, key, protocols, req, socket, head, cb) {
        if (!socket.readable || !socket.writable) return socket.destroy();
        if (socket[kWebSocket]) {
          throw new Error(
            "server.handleUpgrade() was called more than once with the same socket, possibly due to a misconfiguration"
          );
        }
        if (this._state > RUNNING) return abortHandshake(socket, 503);
        const digest = createHash("sha1").update(key + GUID).digest("base64");
        const headers = [
          "HTTP/1.1 101 Switching Protocols",
          "Upgrade: websocket",
          "Connection: Upgrade",
          `Sec-WebSocket-Accept: ${digest}`
        ];
        const ws = new this.options.WebSocket(null, void 0, this.options);
        if (protocols.size) {
          const protocol = this.options.handleProtocols ? this.options.handleProtocols(protocols, req) : protocols.values().next().value;
          if (protocol) {
            headers.push(`Sec-WebSocket-Protocol: ${protocol}`);
            ws._protocol = protocol;
          }
        }
        if (extensions[PerMessageDeflate2.extensionName]) {
          const params = extensions[PerMessageDeflate2.extensionName].params;
          const value = extension2.format({
            [PerMessageDeflate2.extensionName]: [params]
          });
          headers.push(`Sec-WebSocket-Extensions: ${value}`);
          ws._extensions = extensions;
        }
        this.emit("headers", headers, req);
        socket.write(headers.concat("\r\n").join("\r\n"));
        socket.removeListener("error", socketOnError);
        ws.setSocket(socket, head, {
          allowSynchronousEvents: this.options.allowSynchronousEvents,
          maxBufferedChunks: this.options.maxBufferedChunks,
          maxFragments: this.options.maxFragments,
          maxPayload: this.options.maxPayload,
          skipUTF8Validation: this.options.skipUTF8Validation
        });
        if (this.clients) {
          this.clients.add(ws);
          ws.on("close", () => {
            this.clients.delete(ws);
            if (this._shouldEmitClose && !this.clients.size) {
              process.nextTick(emitClose, this);
            }
          });
        }
        cb(ws, req);
      }
    };
    module.exports = WebSocketServer2;
    function addListeners(server, map) {
      for (const event of Object.keys(map)) server.on(event, map[event]);
      return function removeListeners() {
        for (const event of Object.keys(map)) {
          server.removeListener(event, map[event]);
        }
      };
    }
    function emitClose(server) {
      server._state = CLOSED;
      server.emit("close");
    }
    function socketOnError() {
      this.destroy();
    }
    function abortHandshake(socket, code, message, headers) {
      message = message || http2.STATUS_CODES[code];
      headers = {
        Connection: "close",
        "Content-Type": "text/html",
        "Content-Length": Buffer.byteLength(message),
        ...headers
      };
      socket.once("finish", socket.destroy);
      socket.end(
        `HTTP/1.1 ${code} ${http2.STATUS_CODES[code]}\r
` + Object.keys(headers).map((h) => `${h}: ${headers[h]}`).join("\r\n") + "\r\n\r\n" + message
      );
    }
    function abortHandshakeOrEmitwsClientError(server, req, socket, code, message, headers) {
      if (server.listenerCount("wsClientError")) {
        const err = new Error(message);
        Error.captureStackTrace(err, abortHandshakeOrEmitwsClientError);
        server.emit("wsClientError", err, socket, req);
      } else {
        abortHandshake(socket, code, message, headers);
      }
    }
  }
});

// packages/orca-antifan-hub/src/worker.ts
import { spawn } from "node:child_process";
import * as fs3 from "node:fs";
import * as path3 from "node:path";

// packages/orca-antifan-hub/src/bridge-client.ts
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as http from "node:http";
import * as path from "node:path";

// E:/Work/apps/AntiFan/node_modules/ws/wrapper.mjs
var import_stream = __toESM(require_stream(), 1);
var import_extension = __toESM(require_extension(), 1);
var import_permessage_deflate = __toESM(require_permessage_deflate(), 1);
var import_receiver = __toESM(require_receiver(), 1);
var import_sender = __toESM(require_sender(), 1);
var import_subprotocol = __toESM(require_subprotocol(), 1);
var import_websocket = __toESM(require_websocket(), 1);
var import_websocket_server = __toESM(require_websocket_server(), 1);

// packages/orca-antifan-hub/src/bridge-client.ts
var LOOPBACK_HOSTS = /* @__PURE__ */ new Set([
  "127.0.0.1",
  "localhost",
  "::1",
  "[::1]",
  "::ffff:127.0.0.1"
]);
var TERMINAL_PAIRING_ERROR_CODES = /* @__PURE__ */ new Set([
  "PAIRING_GRANT_UNKNOWN",
  "PAIRING_GRANT_CEILING_EXCEEDED",
  "PAIRING_CLIENT_CLASS_MISMATCH",
  "PAIRING_CLIENT_ID_MISMATCH",
  "PAIRING_CODE_REVOKED",
  "INVALID_PAIRING_REQUEST",
  "INVALID_CLIENT_CLASS",
  "LAN_ACCESS_FORBIDDEN",
  "SECRETS_IN_URL_FORBIDDEN",
  "PAYLOAD_TOO_LARGE",
  "FORBIDDEN"
]);
function redactBridgeSecrets(input) {
  if (!input) return "";
  return input.replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, "$1[REDACTED]").replace(/([?&](?:token|secret|code|attachmentSecret)=)[^&\s]+/gi, "$1[REDACTED]").replace(/("(?:token|secret|attachmentSecret|code)"\s*:\s*")[^"]*(")/gi, "$1[REDACTED]$2");
}
function isPidAlive(pid) {
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) {
    return null;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = err?.code;
    return code === "EPERM" ? true : false;
  }
}
function normalizeHost(rawHost) {
  if (typeof rawHost !== "string" || !rawHost.trim()) return "127.0.0.1";
  const trimmed = rawHost.trim().toLowerCase();
  if (!LOOPBACK_HOSTS.has(trimmed)) return null;
  return trimmed === "[::1]" ? "::1" : trimmed;
}
function normalizeHealth(rawHealth) {
  if (rawHealth === "listening" || rawHealth === "degraded" || rawHealth === "down") {
    return rawHealth;
  }
  return "unknown";
}
function livenessRank(pidAlive) {
  if (pidAlive === true) return 2;
  if (pidAlive === null) return 1;
  return 0;
}
function healthRank(health) {
  switch (health) {
    case "listening":
      return 3;
    case "degraded":
      return 2;
    case "unknown":
      return 1;
    case "down":
      return 0;
  }
}
function compareBridgeCandidates(a, b) {
  const liveDiff = livenessRank(b.pidAlive) - livenessRank(a.pidAlive);
  if (liveDiff !== 0) return liveDiff;
  const aNotDown = a.health !== "down" ? 1 : 0;
  const bNotDown = b.health !== "down" ? 1 : 0;
  if (bNotDown !== aNotDown) return bNotDown - aNotDown;
  const hDiff = healthRank(b.health) - healthRank(a.health);
  if (hDiff !== 0) return hDiff;
  const startedDiff = b.startedAt - a.startedAt;
  if (startedDiff !== 0) return startedDiff;
  return (b.isDev ? 1 : 0) - (a.isDev ? 1 : 0);
}
function readInternalBridgeCandidates(dataRoot, options) {
  if (!dataRoot || typeof dataRoot !== "string" || !dataRoot.trim()) {
    return [];
  }
  const configDir = path.join(dataRoot.trim(), "config");
  const fileNames = ["bridge-dev.json", "bridge.json"];
  const checkPid = options?.pidAliveCheck ?? isPidAlive;
  const candidates = [];
  for (const name of fileNames) {
    const filePath = path.join(configDir, name);
    let rawText;
    let statMtime = 0;
    try {
      const stat = fs.statSync(filePath);
      if (!stat.isFile() || stat.size === 0 || stat.size > 65536) continue;
      statMtime = stat.mtimeMs || 0;
      rawText = fs.readFileSync(filePath, "utf8");
    } catch {
      continue;
    }
    let parsed;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      continue;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
    const rec = parsed;
    const port = typeof rec.port === "number" && Number.isInteger(rec.port) ? rec.port : -1;
    if (port <= 0 || port > 65535) continue;
    const host = normalizeHost(rec.host);
    if (!host) continue;
    const pid = typeof rec.pid === "number" && Number.isInteger(rec.pid) && rec.pid > 0 ? rec.pid : null;
    const pidAlive = pid !== null ? checkPid(pid) : null;
    const health = normalizeHealth(rec.health);
    const startedAt = typeof rec.startedAt === "number" && Number.isFinite(rec.startedAt) ? rec.startedAt : statMtime;
    const isDev = typeof rec.isDev === "boolean" ? rec.isDev : name === "bridge-dev.json";
    const token = typeof rec.token === "string" && rec.token.trim() ? rec.token.trim() : "";
    candidates.push({
      file: filePath,
      host,
      port,
      pid,
      pidAlive,
      health,
      startedAt,
      isDev,
      hasToken: token.length > 0,
      token
    });
  }
  candidates.sort(compareBridgeCandidates);
  return candidates;
}
function discoverBridgeCandidates(dataRoot, options) {
  return readInternalBridgeCandidates(dataRoot, options).map(
    ({ token: _redacted, ...publicCandidate }) => {
      void _redacted;
      return publicCandidate;
    }
  );
}
function pickLiveBridgeCandidate(dataRoot, options) {
  const candidates = discoverBridgeCandidates(dataRoot, options);
  const live = candidates.find((c) => c.pidAlive === true && c.health !== "down");
  return live ?? null;
}
function isBridgeAlive(dataRoot, options) {
  return pickLiveBridgeCandidate(dataRoot, options) !== null;
}
function validateWebHubUrl(rawUrl) {
  const trimmed = typeof rawUrl === "string" ? rawUrl.trim() : "";
  if (!trimmed) {
    return { ok: false, error: "URL kh\xF4ng \u0111\u01B0\u1EE3c \u0111\u1EC3 tr\u1ED1ng." };
  }
  let normalized = trimmed;
  const hostPortPattern = /^(?:localhost|127\.0\.0\.1|\[::1\]|[^\s/:]+\.[^\s/:]+):\d+(?:[/?#]|$)/i;
  if (hostPortPattern.test(normalized) || !/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(normalized)) {
    if (/^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:[/?#]|$)/i.test(normalized)) {
      normalized = `http://${normalized}`;
    } else if (/^[^\s/]+\.[^\s/]+/.test(normalized)) {
      normalized = `https://${normalized}`;
    } else {
      return { ok: false, error: `URL '${trimmed}' kh\xF4ng h\u1EE3p l\u1EC7.` };
    }
  }
  let parsed;
  try {
    parsed = new URL(normalized);
  } catch {
    return { ok: false, error: `URL '${trimmed}' kh\xF4ng \u0111\xFAng \u0111\u1ECBnh d\u1EA1ng.` };
  }
  if (parsed.protocol === "http:" || parsed.protocol === "https:") {
    return { ok: true, url: parsed.toString() };
  }
  if (parsed.protocol === "about:" && parsed.href === "about:blank") {
    return { ok: true, url: "about:blank" };
  }
  return {
    ok: false,
    error: `Ch\u1EC9 h\u1ED7 tr\u1EE3 URL http://, https:// ho\u1EB7c about:blank (kh\xF4ng ch\u1EA5p nh\u1EADn ${parsed.protocol}).`
  };
}
var BridgeRpcError = class extends Error {
  code;
  status;
  authorityRevision;
  constructor(code, message, options) {
    super(redactBridgeSecrets(message));
    this.name = "BridgeRpcError";
    this.code = code;
    this.status = options?.status;
    this.authorityRevision = options?.authorityRevision;
  }
};
function httpJsonRequest(host, port, method, requestPath, options) {
  const timeoutMs = options?.timeoutMs ?? 6e3;
  const serialized = options?.body !== void 0 ? JSON.stringify(options.body) : "";
  const headers = {
    ...options?.headers ?? {}
  };
  if (method === "POST") {
    headers["Content-Type"] = "application/json";
    headers["Content-Length"] = String(Buffer.byteLength(serialized, "utf8"));
  }
  return new Promise((resolve3, reject) => {
    const req = http.request(
      {
        hostname: host,
        port,
        path: requestPath,
        method,
        headers
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => {
          chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
        });
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let parsed = {};
          try {
            const raw = text.trim() ? JSON.parse(text) : {};
            if (raw && typeof raw === "object" && !Array.isArray(raw)) {
              parsed = raw;
            }
          } catch {
            reject(
              new BridgeRpcError(
                "INVALID_JSON_RESPONSE",
                `Bridge tr\u1EA3 v\u1EC1 JSON kh\xF4ng h\u1EE3p l\u1EC7 (HTTP ${res.statusCode ?? 0})`,
                { status: res.statusCode }
              )
            );
            return;
          }
          const status = res.statusCode ?? 0;
          if (status >= 200 && status < 300) {
            resolve3(parsed);
            return;
          }
          const code = typeof parsed.error === "string" && parsed.error.trim() ? parsed.error.trim() : `HTTP_${status}`;
          const message = typeof parsed.message === "string" && parsed.message.trim() ? parsed.message.trim() : typeof parsed.error === "string" && parsed.error.trim() ? parsed.error.trim() : `HTTP ${status}`;
          reject(new BridgeRpcError(code, message, { status }));
        });
      }
    );
    req.setTimeout(timeoutMs, () => {
      req.destroy(new BridgeRpcError("BRIDGE_TIMEOUT", `H\u1EBFt th\u1EDDi gian ch\u1EDD HTTP ${method} ${requestPath}`));
    });
    req.on("error", (err) => {
      if (err instanceof BridgeRpcError) {
        reject(err);
        return;
      }
      const code = err?.code;
      if (code === "ECONNREFUSED" || code === "ECONNRESET" || code === "EHOSTUNREACH") {
        reject(new BridgeRpcError("BRIDGE_UNREACHABLE", err.message));
      } else {
        reject(new BridgeRpcError("BRIDGE_HTTP_ERROR", err.message));
      }
    });
    if (method === "POST") {
      req.write(serialized);
    }
    req.end();
  });
}
function buildWsUrl(host, port) {
  const formattedHost = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
  return `ws://${formattedHost}:${port}`;
}
function sleep(ms) {
  return new Promise((resolve3) => setTimeout(resolve3, ms));
}
function normalizeTabRow(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rec = raw;
  const id = typeof rec.id === "string" ? rec.id : typeof rec.tabId === "string" ? rec.tabId : "";
  if (!id.trim()) return null;
  return {
    id: id.trim(),
    title: typeof rec.title === "string" && rec.title.trim() ? rec.title.trim() : "(Ch\u01B0a c\xF3 ti\xEAu \u0111\u1EC1)",
    url: typeof rec.url === "string" ? rec.url : "about:blank",
    active: Boolean(rec.active || rec.isBoundTab),
    ...typeof rec.ephemeral === "boolean" ? { ephemeral: rec.ephemeral } : {},
    ...typeof rec.projectId === "string" || rec.projectId === null ? { projectId: rec.projectId } : {},
    ...typeof rec.cookieJar === "string" || rec.cookieJar === null ? { cookieJar: rec.cookieJar } : {},
    ...typeof rec.muted === "boolean" ? { muted: rec.muted } : {}
  };
}
var BridgeClient = class {
  dataRoot;
  cwd;
  timeoutMs;
  pidAliveCheck;
  ws = null;
  activeCandidate = null;
  pairingSession = null;
  connectInFlight = null;
  connectionEpoch = 0;
  disposed = false;
  pendingRpcs = /* @__PURE__ */ new Map();
  connectingWs = /* @__PURE__ */ new Set();
  constructor(options) {
    this.dataRoot = options?.dataRoot?.trim() || "E:/Work/.antifan-data";
    this.cwd = options?.cwd?.trim() || void 0;
    this.timeoutMs = options?.timeoutMs ?? 8e3;
    this.pidAliveCheck = options?.pidAliveCheck;
  }
  setDataRoot(dataRoot) {
    const trimmed = dataRoot.trim();
    if (trimmed && trimmed !== this.dataRoot) {
      this.dataRoot = trimmed;
      this.resetConnection();
    }
  }
  setCwd(cwd) {
    const next = cwd?.trim() || void 0;
    if (next !== this.cwd) {
      this.cwd = next;
    }
  }
  getDataRoot() {
    return this.dataRoot;
  }
  isAlive() {
    return isBridgeAlive(this.dataRoot, { pidAliveCheck: this.pidAliveCheck });
  }
  readOfflineSummary() {
    const candidates = readInternalBridgeCandidates(this.dataRoot, {
      pidAliveCheck: this.pidAliveCheck
    });
    const bestLive = candidates.find((c) => c.pidAlive === true && c.health !== "down");
    const selected = bestLive ?? candidates[0] ?? null;
    if (!selected || !bestLive) {
      return {
        alive: false,
        health: selected?.health ?? "down",
        port: selected?.port ?? null,
        host: selected?.host ?? null,
        pid: selected?.pid ?? null,
        isDev: selected?.isDev ?? false,
        activeTabId: null,
        tabCount: 0,
        inspecting: false,
        mode: "offline",
        error: null
      };
    }
    return {
      alive: true,
      health: bestLive.health,
      port: bestLive.port,
      host: bestLive.host,
      pid: bestLive.pid,
      isDev: bestLive.isDev,
      activeTabId: this.pairingSession?.boundTabId ?? null,
      tabCount: 0,
      inspecting: false,
      mode: bestLive.token ? "direct-token" : "pairing",
      error: null
    };
  }
  closeSocketSafely(sock) {
    const noopError = () => {
    };
    try {
      sock.on("error", noopError);
      if (sock.readyState === import_websocket.default.OPEN || sock.readyState === import_websocket.default.CONNECTING) {
        sock.once("close", () => {
          try {
            sock.removeAllListeners();
            sock.on("error", noopError);
          } catch {
          }
        });
        sock.close();
      } else {
        sock.removeAllListeners();
        sock.on("error", noopError);
      }
    } catch {
    }
  }
  resetConnection() {
    this.connectionEpoch += 1;
    const sock = this.ws;
    this.ws = null;
    this.activeCandidate = null;
    this.pairingSession = null;
    const pending = [...this.pendingRpcs.values()];
    this.pendingRpcs.clear();
    for (const rejectRpc of pending) {
      rejectRpc(new BridgeRpcError("WS_CLOSED", "WS_CLOSED: connection reset"));
    }
    if (sock) {
      this.closeSocketSafely(sock);
    }
    for (const connecting of this.connectingWs) {
      if (connecting !== sock) {
        this.closeSocketSafely(connecting);
      }
    }
    this.connectingWs.clear();
  }
  dispose() {
    this.disposed = true;
    this.resetConnection();
    this.connectInFlight = null;
  }
  async performPairing(candidate, isCancelled) {
    let lastError = null;
    const maxAttempts = 3;
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      if (isCancelled?.()) {
        throw new BridgeRpcError("WS_CLOSED", "WS_CLOSED: connection reset");
      }
      if (attempt > 0) {
        await sleep(150 * attempt);
        if (isCancelled?.()) {
          throw new BridgeRpcError("WS_CLOSED", "WS_CLOSED: connection reset");
        }
      }
      try {
        const challenge = await httpJsonRequest(
          candidate.host,
          candidate.port,
          "POST",
          "/api/pairing/challenge",
          { body: {}, timeoutMs: this.timeoutMs }
        );
        if (isCancelled?.()) {
          throw new BridgeRpcError("WS_CLOSED", "WS_CLOSED: connection reset");
        }
        const code = typeof challenge.code === "string" ? challenge.code.trim() : "";
        if (!challenge.success || !code) {
          throw new BridgeRpcError("PAIRING_CHALLENGE_FAILED", "Bridge kh\xF4ng c\u1EA5p m\xE3 gh\xE9p c\u1EB7p.");
        }
        const exchange = await httpJsonRequest(
          candidate.host,
          candidate.port,
          "POST",
          "/api/pairing/exchange",
          {
            body: {
              code,
              clientClass: "mcp",
              requestedGrant: "write",
              ...this.cwd ? { cwd: this.cwd } : {}
            },
            timeoutMs: this.timeoutMs
          }
        );
        if (isCancelled?.()) {
          throw new BridgeRpcError("WS_CLOSED", "WS_CLOSED: connection reset");
        }
        const attachmentId = typeof exchange.attachmentId === "string" ? exchange.attachmentId : "";
        const secret = typeof exchange.secret === "string" ? exchange.secret : "";
        const authorityRevision = typeof exchange.authorityRevision === "string" ? exchange.authorityRevision : "";
        if (!exchange.success || !attachmentId || !secret || !authorityRevision) {
          throw new BridgeRpcError("PAIRING_EXCHANGE_FAILED", "Bridge kh\xF4ng tr\u1EA3 v\u1EC1 phi\xEAn g\u1EAFn h\u1EE3p l\u1EC7.");
        }
        return {
          attachmentId,
          secret,
          authorityRevision,
          boundTabId: null
        };
      } catch (err) {
        if (isCancelled?.()) {
          throw err instanceof Error ? err : new BridgeRpcError("WS_CLOSED", "WS_CLOSED: connection reset");
        }
        lastError = err;
        const code = err instanceof BridgeRpcError ? err.code : "";
        if (code === "BRIDGE_UNREACHABLE" || TERMINAL_PAIRING_ERROR_CODES.has(code)) {
          throw err;
        }
      }
    }
    if (lastError instanceof Error) throw lastError;
    throw new BridgeRpcError("PAIRING_UNAVAILABLE", "Kh\xF4ng th\u1EC3 gh\xE9p c\u1EB7p v\u1EDBi AntiFan Bridge.");
  }
  openWebSocket(wsUrl, headers) {
    return new Promise((resolve3, reject) => {
      const ws = new import_websocket.default(wsUrl, { headers });
      ws.on("error", () => {
      });
      this.connectingWs.add(ws);
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          this.connectingWs.delete(ws);
          this.closeSocketSafely(ws);
          reject(new BridgeRpcError("BRIDGE_TIMEOUT", `K\u1EBFt n\u1ED1i WebSocket qu\xE1 h\u1EA1n t\u1EDBi ${wsUrl}`));
        }
      }, this.timeoutMs);
      ws.once("open", () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          this.connectingWs.delete(ws);
          resolve3(ws);
        }
      });
      ws.once("error", (err) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          this.connectingWs.delete(ws);
          const code = err?.code;
          reject(
            new BridgeRpcError(
              code === "ECONNREFUSED" ? "BRIDGE_UNREACHABLE" : "WS_CONNECT_ERROR",
              err.message
            )
          );
        }
      });
      ws.once("close", (code, reason) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          this.connectingWs.delete(ws);
          reject(
            new BridgeRpcError(
              code === 4001 || code === 4003 ? "WS_AUTH_REFUSED" : "WS_CLOSED",
              `WebSocket \u0111\xF3ng s\u1EDBm (${code}): ${reason?.toString() || "Unauthorized"}`
            )
          );
        }
      });
    });
  }
  async ensureConnected() {
    if (this.disposed) {
      throw new BridgeRpcError("WS_CLOSED", "BridgeClient \u0111\xE3 b\u1ECB dispose.");
    }
    const candidates = readInternalBridgeCandidates(this.dataRoot, {
      pidAliveCheck: this.pidAliveCheck
    }).filter((c) => c.pidAlive === true && c.health !== "down");
    if (candidates.length === 0) {
      this.resetConnection();
      throw new BridgeRpcError("MCP_BRIDGE_OFFLINE", "AntiFan Web Hub Bridge \u0111ang t\u1EAFt.");
    }
    const preferred = candidates[0];
    if (this.ws && this.ws.readyState === import_websocket.default.OPEN && this.activeCandidate && this.activeCandidate.host === preferred.host && this.activeCandidate.port === preferred.port && this.activeCandidate.pid === preferred.pid && this.activeCandidate.token === preferred.token) {
      return {
        ws: this.ws,
        candidate: this.activeCandidate,
        session: this.pairingSession
      };
    }
    if (this.connectInFlight) {
      await this.connectInFlight;
      if (this.disposed) {
        throw new BridgeRpcError("WS_CLOSED", "BridgeClient \u0111\xE3 b\u1ECB dispose.");
      }
      if (this.ws && this.ws.readyState === import_websocket.default.OPEN && this.activeCandidate) {
        return {
          ws: this.ws,
          candidate: this.activeCandidate,
          session: this.pairingSession
        };
      }
    }
    const flight = (async () => {
      this.resetConnection();
      const epoch = this.connectionEpoch;
      const isStale = () => this.disposed || epoch !== this.connectionEpoch;
      const assertStillCurrent = (openedWs) => {
        if (isStale()) {
          if (openedWs) this.closeSocketSafely(openedWs);
          throw new BridgeRpcError("WS_CLOSED", "WS_CLOSED: connection reset");
        }
      };
      let lastErr = null;
      for (const candidate of candidates) {
        assertStillCurrent();
        try {
          const wsUrl = buildWsUrl(candidate.host, candidate.port);
          let session = null;
          let headers;
          if (candidate.token) {
            headers = { Authorization: `Bearer ${candidate.token}` };
          } else {
            session = await this.performPairing(candidate, isStale);
            assertStillCurrent();
            headers = {
              Authorization: `Bearer ${session.secret}`,
              "x-antifan-attachment-secret": session.secret
            };
          }
          const ws = await this.openWebSocket(wsUrl, headers);
          assertStillCurrent(ws);
          ws.on("close", () => {
            if (this.ws === ws) {
              this.ws = null;
            }
          });
          ws.on("error", () => {
            if (this.ws === ws) {
              this.ws = null;
            }
          });
          this.ws = ws;
          this.activeCandidate = candidate;
          this.pairingSession = session;
          return;
        } catch (err) {
          if (isStale()) throw err;
          lastErr = err;
        }
      }
      if (lastErr instanceof Error) throw lastErr;
      throw new BridgeRpcError("BRIDGE_UNREACHABLE", "Kh\xF4ng th\u1EC3 k\u1EBFt n\u1ED1i t\u1EDBi AntiFan Web Hub Bridge.");
    })();
    this.connectInFlight = flight;
    try {
      await flight;
    } finally {
      if (this.connectInFlight === flight) {
        this.connectInFlight = null;
      }
    }
    if (this.disposed || !this.ws || !this.activeCandidate) {
      throw new BridgeRpcError("MCP_BRIDGE_OFFLINE", "Kh\xF4ng th\u1EC3 thi\u1EBFt l\u1EADp phi\xEAn WebSocket v\u1EDBi Bridge.");
    }
    return {
      ws: this.ws,
      candidate: this.activeCandidate,
      session: this.pairingSession
    };
  }
  sendWsRpc(ws, method, params) {
    return new Promise((resolve3, reject) => {
      const id = `wh_${Date.now()}_${crypto.randomBytes(4).toString("hex")}`;
      let settled = false;
      const cleanup = () => {
        clearTimeout(timer);
        this.pendingRpcs.delete(id);
        ws.off("message", onMessage);
        ws.off("close", onClose);
      };
      const fail = (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      };
      const timer = setTimeout(() => {
        fail(new BridgeRpcError("RPC_TIMEOUT", `H\u1EBFt th\u1EDDi gian ch\u1EDD RPC '${method}'.`));
      }, this.timeoutMs);
      const onClose = () => {
        fail(new BridgeRpcError("WS_CLOSED", `K\u1EBFt n\u1ED1i Bridge b\u1ECB \u0111\xF3ng khi \u0111ang g\u1ECDi '${method}'.`));
      };
      const onMessage = (raw) => {
        let parsed;
        try {
          parsed = JSON.parse(raw.toString());
        } catch {
          return;
        }
        if (parsed.id !== id) return;
        if (settled) return;
        settled = true;
        cleanup();
        if (parsed.success === true) {
          resolve3(parsed.data);
          return;
        }
        const dataObj = parsed.data && typeof parsed.data === "object" && !Array.isArray(parsed.data) ? parsed.data : void 0;
        const errText = typeof parsed.error === "string" && parsed.error.trim() ? parsed.error.trim() : typeof dataObj?.message === "string" ? dataObj.message : `RPC '${method}' th\u1EA5t b\u1EA1i`;
        const leadingCodeMatch = /^([A-Z][A-Z0-9_]{2,}):/.exec(errText);
        let code = typeof dataObj?.code === "string" && dataObj.code.trim() ? dataObj.code.trim() : leadingCodeMatch?.[1];
        if (!code) {
          code = /^Unknown\s+(?:bridge\s+)?method\b/i.test(errText) ? "UNKNOWN_METHOD" : "BRIDGE_RPC_FAILED";
        }
        const nextRev = typeof dataObj?.replacementAuthorityRevision === "string" ? dataObj.replacementAuthorityRevision : typeof dataObj?.authorityRevision === "string" ? dataObj.authorityRevision : void 0;
        reject(new BridgeRpcError(code, errText, { authorityRevision: nextRev }));
      };
      this.pendingRpcs.set(id, fail);
      ws.on("message", onMessage);
      ws.on("close", onClose);
      try {
        ws.send(JSON.stringify({ id, method, params }));
      } catch (err) {
        fail(
          new BridgeRpcError(
            "WS_SEND_FAILED",
            err instanceof Error ? err.message : String(err)
          )
        );
      }
    });
  }
  async dispatchCapability(capabilityName, params, retried = false) {
    const conn = await this.ensureConnected();
    const session = conn.session;
    if (!session) {
      throw new BridgeRpcError("SESSION_MISSING", "Kh\xF4ng c\xF3 phi\xEAn pairing \u0111\u1EC3 g\u1ECDi capability.");
    }
    try {
      const resp = await this.sendWsRpc(conn.ws, "antifan.capability.dispatch", {
        name: capabilityName,
        params,
        attachmentId: session.attachmentId,
        attachmentSecret: session.secret,
        authorityRevision: session.authorityRevision,
        requestId: `req_${crypto.randomBytes(6).toString("hex")}`,
        idempotencyKey: `idem_${crypto.randomBytes(6).toString("hex")}`
      });
      const nextRev = typeof resp?.replacementAuthorityRevision === "string" ? resp.replacementAuthorityRevision : typeof resp?.authorityRevision === "string" ? resp.authorityRevision : void 0;
      if (nextRev) {
        session.authorityRevision = nextRev;
      }
      return resp?.data ?? resp;
    } catch (err) {
      if (err instanceof BridgeRpcError) {
        if (err.authorityRevision) {
          session.authorityRevision = err.authorityRevision;
        }
        if (!retried && (err.code === "AUTHORITY_STALE" || err.code === "ATTACHMENT_INVALID" || err.code === "WS_CLOSED" || err.code === "WS_SEND_FAILED")) {
          this.resetConnection();
          return this.dispatchCapability(capabilityName, params, true);
        }
      }
      throw err;
    }
  }
  async ensureTargetTabBound(tabId) {
    if (!this.pairingSession || this.pairingSession.boundTabId === tabId) return;
    await this.dispatchCapability("browser.rebind-target", { tabId });
    if (this.pairingSession) {
      this.pairingSession.boundTabId = tabId;
    }
  }
  async listTabs() {
    const conn = await this.ensureConnected();
    if (!conn.session) {
      const resp = await this.sendWsRpc(conn.ws, "antifan.getTabs", {});
      const rawTabs = Array.isArray(resp?.tabs) ? resp.tabs : [];
      const activeTabId2 = typeof resp?.activeTabId === "string" ? resp.activeTabId : null;
      const tabs2 = rawTabs.map((row) => normalizeTabRow(row)).filter((t) => t !== null).map((t) => ({ ...t, active: activeTabId2 ? t.id === activeTabId2 : t.active }));
      return { tabs: tabs2, activeTabId: activeTabId2 ?? tabs2.find((t) => t.active)?.id ?? null };
    }
    const result = await this.dispatchCapability("browser.list-tabs", { all: true });
    const rawList = Array.isArray(result) ? result : result && typeof result === "object" && Array.isArray(result.tabs) ? result.tabs : [];
    const tabs = rawList.map((row) => normalizeTabRow(row)).filter((t) => t !== null);
    const activeTabId = tabs.find((t) => t.active)?.id ?? null;
    return { tabs, activeTabId };
  }
  async openUrl(rawUrl, options) {
    const validated = validateWebHubUrl(rawUrl);
    if (!validated.ok) {
      throw new BridgeRpcError("INVALID_URL", validated.error);
    }
    const activate2 = options?.activate ?? true;
    const conn = await this.ensureConnected();
    if (!conn.session) {
      const resp2 = await this.sendWsRpc(conn.ws, "antifan.openTab", {
        url: validated.url,
        activate: activate2,
        userFacing: true
      });
      return {
        ok: true,
        url: validated.url,
        tabId: typeof resp2?.tabId === "string" ? resp2.tabId : null
      };
    }
    const resp = await this.dispatchCapability("browser.open-tab", {
      url: validated.url,
      activate: activate2,
      userFacing: true,
      bind: false
    });
    return {
      ok: true,
      url: validated.url,
      tabId: typeof resp?.tabId === "string" ? resp.tabId : null
    };
  }
  async switchTab(tabId) {
    const trimmed = typeof tabId === "string" ? tabId.trim() : "";
    if (!trimmed) {
      throw new BridgeRpcError("INVALID_ARGUMENT", "Thi\u1EBFu tabId \u0111\u1EC3 chuy\u1EC3n tab.");
    }
    const conn = await this.ensureConnected();
    if (!conn.session) {
      const resp = await this.sendWsRpc(conn.ws, "antifan.switchTab", { tabId: trimmed });
      return { ok: resp?.switched !== false, tabId: trimmed };
    }
    await this.ensureTargetTabBound(trimmed);
    try {
      const resp = await this.dispatchCapability("browser.switch-tab", {
        tabId: trimmed,
        restoreWindow: true
      });
      return { ok: resp?.switched !== false, tabId: trimmed };
    } catch (err) {
      if (err instanceof BridgeRpcError && (err.code === "TARGET_REQUIRED" || err.code === "TARGET_STALE" || err.code === "CROSS_TAB_TARGET")) {
        if (this.pairingSession) this.pairingSession.boundTabId = null;
        await this.ensureTargetTabBound(trimmed);
        const resp = await this.dispatchCapability("browser.switch-tab", {
          tabId: trimmed,
          restoreWindow: true
        });
        return { ok: resp?.switched !== false, tabId: trimmed };
      }
      throw err;
    }
  }
  async reloadTab(tabId) {
    const trimmed = typeof tabId === "string" && tabId.trim() ? tabId.trim() : void 0;
    const conn = await this.ensureConnected();
    if (!conn.session) {
      const resp = await this.sendWsRpc(
        conn.ws,
        "antifan.reload",
        trimmed ? { tabId: trimmed } : {}
      );
      return { ok: resp?.reloaded !== false, tabId: trimmed ?? null };
    }
    let targetTabId = trimmed;
    if (!targetTabId) {
      const { tabs, activeTabId } = await this.listTabs();
      targetTabId = activeTabId ?? tabs[0]?.id;
    }
    if (!targetTabId) {
      throw new BridgeRpcError("TARGET_REQUIRED", "Kh\xF4ng c\xF3 tab n\xE0o \u0111ang m\u1EDF \u0111\u1EC3 t\u1EA3i l\u1EA1i.");
    }
    await this.ensureTargetTabBound(targetTabId);
    try {
      const resp = await this.dispatchCapability("browser.reload", { tabId: targetTabId });
      return { ok: resp?.reloaded !== false, tabId: targetTabId };
    } catch (err) {
      if (err instanceof BridgeRpcError && (err.code === "TARGET_REQUIRED" || err.code === "TARGET_STALE" || err.code === "CROSS_TAB_TARGET")) {
        if (this.pairingSession) this.pairingSession.boundTabId = null;
        await this.ensureTargetTabBound(targetTabId);
        const resp = await this.dispatchCapability("browser.reload", { tabId: targetTabId });
        return { ok: resp?.reloaded !== false, tabId: targetTabId };
      }
      throw err;
    }
  }
  async setProjectAppearance(input, retried = false) {
    const projectId = typeof input?.projectId === "string" ? input.projectId.trim() : "";
    if (!projectId) {
      throw new BridgeRpcError("INVALID_ARGUMENT", "Thi\u1EBFu projectId \u0111\u1EC3 c\u1EADp nh\u1EADt appearance.");
    }
    const orcaTarget = input.orcaTarget === null ? null : typeof input.orcaTarget === "string" ? input.orcaTarget.trim() : null;
    const conn = await this.ensureConnected();
    try {
      const rawResp = await this.sendWsRpc(conn.ws, "antifan.project.setAppearance", {
        projectId,
        orcaTarget
      });
      const rec = rawResp && typeof rawResp === "object" && !Array.isArray(rawResp) ? rawResp : {};
      const status = typeof rec.status === "string" ? rec.status : void 0;
      const ok = rec.ok !== false && status !== "FAILED" && status !== "UNKNOWN_PROJECT";
      const resolvedProjectId = typeof rec.projectId === "string" && rec.projectId.trim() ? rec.projectId.trim() : projectId;
      let appearance;
      if (rec.appearance && typeof rec.appearance === "object" && !Array.isArray(rec.appearance)) {
        appearance = { ...rec.appearance };
      } else if (typeof rec.color === "string" || typeof rec.starred === "boolean" || typeof rec.orcaTarget === "string") {
        appearance = {
          ...typeof rec.color === "string" ? { color: rec.color } : {},
          ...typeof rec.starred === "boolean" ? { starred: rec.starred } : {},
          ...typeof rec.orcaTarget === "string" ? { orcaTarget: rec.orcaTarget } : {}
        };
      }
      const resolvedOrcaTarget = typeof rec.orcaTarget === "string" ? rec.orcaTarget : typeof appearance?.orcaTarget === "string" ? appearance.orcaTarget : void 0;
      if (!ok) {
        const reason = typeof rec.reason === "string" && rec.reason.trim() ? rec.reason.trim() : typeof rec.error === "string" && rec.error.trim() ? rec.error.trim() : status === "UNKNOWN_PROJECT" ? "UNKNOWN_PROJECT" : "BRIDGE_RPC_FAILED";
        throw new BridgeRpcError(reason, `${reason}: Kh\xF4ng th\u1EC3 c\u1EADp nh\u1EADt orcaTarget tr\xEAn Bridge.`);
      }
      return {
        ok: true,
        projectId: resolvedProjectId,
        ...resolvedOrcaTarget !== void 0 ? { orcaTarget: resolvedOrcaTarget } : {},
        ...appearance ? { appearance } : {}
      };
    } catch (err) {
      if (err instanceof BridgeRpcError) {
        if (err.authorityRevision && conn.session) {
          conn.session.authorityRevision = err.authorityRevision;
        }
        if (!retried && (err.code === "AUTHORITY_STALE" || err.code === "ATTACHMENT_INVALID" || err.code === "WS_CLOSED" || err.code === "WS_SEND_FAILED")) {
          this.resetConnection();
          return this.setProjectAppearance({ projectId, orcaTarget }, true);
        }
      }
      throw err;
    }
  }
  async toggleInspect() {
    const conn = await this.ensureConnected();
    if (!conn.session) {
      const resp2 = await this.sendWsRpc(conn.ws, "antifan.toggleInspect", {});
      return { ok: true, inspecting: Boolean(resp2?.inspecting) };
    }
    const resp = await this.dispatchCapability("browser.toggle-inspect", {});
    return { ok: true, inspecting: Boolean(resp?.inspecting) };
  }
  async getLiveStatus() {
    const offlineSummary = this.readOfflineSummary();
    if (!offlineSummary.alive) return offlineSummary;
    const conn = await this.ensureConnected();
    const headers = conn.session ? {
      Authorization: `Bearer ${conn.session.secret}`,
      "x-antifan-attachment-secret": conn.session.secret
    } : conn.candidate.token ? { Authorization: `Bearer ${conn.candidate.token}` } : {};
    let statusData = null;
    try {
      if (Object.keys(headers).length > 0) {
        statusData = await httpJsonRequest(conn.candidate.host, conn.candidate.port, "GET", "/status", {
          headers,
          timeoutMs: this.timeoutMs
        });
      }
    } catch {
      statusData = null;
    }
    if (!statusData && !conn.session) {
      try {
        statusData = await this.sendWsRpc(conn.ws, "antifan.getStatus", {});
      } catch {
        statusData = null;
      }
    }
    return {
      alive: true,
      health: normalizeHealth(statusData?.health ?? conn.candidate.health),
      port: conn.candidate.port,
      host: conn.candidate.host,
      pid: conn.candidate.pid,
      isDev: conn.candidate.isDev,
      activeTabId: typeof statusData?.activeTabId === "string" ? statusData.activeTabId : offlineSummary.activeTabId,
      tabCount: typeof statusData?.tabCount === "number" && Number.isFinite(statusData.tabCount) ? statusData.tabCount : offlineSummary.tabCount,
      inspecting: Boolean(statusData?.inspecting),
      mode: conn.session ? "pairing" : "direct-token",
      error: null
    };
  }
};

// packages/orca-antifan-hub/src/browser-default-guard.ts
var REFUSED_PLAYWRIGHT_ANTIFAN_FIRST = "REFUSED_PLAYWRIGHT_ANTIFAN_FIRST";
var REFUSED_ORCA_BROWSER_ANTIFAN_FIRST = "REFUSED_ORCA_BROWSER_ANTIFAN_FIRST";
var FALLBACK_ERROR_CODES = [
  "MCP_BRIDGE_OFFLINE",
  "MCP_NOT_CONNECTED",
  "BRIDGE_UNREACHABLE",
  "PAIRING_UNAVAILABLE",
  "TERMINAL_TAB_CLOSED",
  "TARGET_STALE",
  "TARGET_REQUIRED",
  "CAPABILITY_NOT_FOUND",
  "NO_RENDER_SURFACE"
];
var FALLBACK_ERROR_CODES_PATTERN = FALLBACK_ERROR_CODES.join("|");
var FALLBACK_ERROR_RE = new RegExp(`\\b(${FALLBACK_ERROR_CODES_PATTERN})\\b`);
var STRUCTURED_ERROR_CODE_RE = new RegExp(`"code"\\s*:\\s*"(${FALLBACK_ERROR_CODES_PATTERN})"`);
var LEADING_ERROR_LINE_RE = new RegExp(
  `^(?:Error:\\s*(${FALLBACK_ERROR_CODES_PATTERN})\\b|(${FALLBACK_ERROR_CODES_PATTERN})\\s*:)`,
  "m"
);
var ORCA_BROWSER_SINGLE_SUBCOMMANDS = /* @__PURE__ */ new Set([
  "goto",
  "snapshot",
  "screenshot",
  "full-screenshot",
  "click",
  "fill",
  "type",
  "hover",
  "scroll",
  "keypress",
  "select",
  "check",
  "focus",
  "upload",
  "wait",
  "eval",
  "exec",
  "dialog",
  "viewport",
  "pdf",
  "cookie",
  "capture",
  "console",
  "network",
  "back",
  "reload",
  "inserttext",
  "mouse"
]);
var ORCA_TAB_SUBCOMMANDS = /* @__PURE__ */ new Set([
  "create",
  "switch",
  "close",
  "current",
  "list",
  "show",
  "profile"
]);
var ORCA_GLOBAL_VALUE_FLAGS = /* @__PURE__ */ new Set([
  "--workspace",
  "-w",
  "--host",
  "--environment",
  "--env",
  "-e",
  "--tab",
  "-t",
  "--profile",
  "-p",
  "--session",
  "--format",
  "--output",
  "-o"
]);
var ENV_VAR_ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=.*/;
var ALLOW_BYPASS_TOKEN_RE = /^(?:export\s+|set\s+)?ANTIFAN_ALLOW_ORCA_BROWSER=1$/i;
var POWERSHELL_BYPASS_RE = /^\$env:ANTIFAN_ALLOW_ORCA_BROWSER\s*=\s*['"]?1['"]?$/i;
function isClaudeCodeAgent(agent) {
  if (typeof agent !== "string") return false;
  const normalized = agent.trim().toLowerCase();
  return normalized === "claude" || normalized === "claude-code";
}
function isWslWorkspacePath(rawPath) {
  if (typeof rawPath !== "string") return false;
  const trimmed = rawPath.trim();
  return /^(\\\\wsl\.localhost\\|\\\\wsl\$\\|\/\/wsl\.localhost\/|\/\/wsl\$\/)/i.test(trimmed);
}
function scopeKeyOf(event) {
  if (typeof event.terminalId === "string" && event.terminalId.trim().length > 0) {
    return event.terminalId.trim();
  }
  if (typeof event.workspaceId === "string" && event.workspaceId.trim().length > 0) {
    return event.workspaceId.trim();
  }
  return "default";
}
function planAgentLaunchEnv(event, options) {
  if (!options.autoInjectEnv) return null;
  if (options.isLocalWorkspace === false) return null;
  if (options.workspacePath && isWslWorkspacePath(options.workspacePath)) return null;
  const currentEnv = event.env ?? {};
  const additions = {};
  const setIfMissing = (key, value) => {
    if (typeof value !== "string" || value.trim().length === 0) return;
    if (Object.prototype.hasOwnProperty.call(currentEnv, key)) return;
    additions[key] = value;
  };
  setIfMissing("ANTIFAN_DEFAULT_BROWSER", "antifan-web-hub");
  setIfMissing("ANTIFAN_DATA_ROOT", options.webHubDataRoot.trim());
  setIfMissing("ANTIFAN_WORKSPACE_ROOT", options.workspacePath?.trim());
  setIfMissing("ANTIFAN_ORCA_WORKSPACE_ID", event.workspaceId?.trim());
  if (Object.keys(additions).length === 0) return null;
  return { ...currentEnv, ...additions };
}
function tokenizeShell(command) {
  const tokens = [];
  let current = "";
  let currentQuoted = false;
  let hasToken = false;
  let quote = null;
  const flush = () => {
    if (hasToken) {
      tokens.push({ value: current, quoted: currentQuoted });
      current = "";
      currentQuoted = false;
      hasToken = false;
    }
  };
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i] ?? "";
    const next = command[i + 1] ?? "";
    if (quote !== null) {
      if (ch === quote) {
        quote = null;
        continue;
      }
      if (quote === '"' && ch === "\\" && (next === '"' || next === "\\" || next === "$")) {
        current += next;
        i += 1;
        continue;
      }
      current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      currentQuoted = true;
      hasToken = true;
      continue;
    }
    if (ch === "\\" && (next === '"' || next === "'" || next === " ")) {
      current += next;
      hasToken = true;
      i += 1;
      continue;
    }
    if (ch === "#" && !hasToken) {
      while (i < command.length && command[i] !== "\n") {
        i += 1;
      }
      if (command[i] === "\n") {
        tokens.push({ value: ";", quoted: false, isSeparator: true });
      }
      continue;
    }
    if (ch === ";" || ch === "\n" || ch === "\r") {
      flush();
      tokens.push({ value: ";", quoted: false, isSeparator: true });
      continue;
    }
    if (ch === "&" && next === "&" || ch === "|" && next === "|") {
      flush();
      tokens.push({ value: ch + next, quoted: false, isSeparator: true });
      i += 1;
      continue;
    }
    if (ch === "|" || ch === "&") {
      if (ch === "&" && !hasToken && (tokens.length === 0 || tokens[tokens.length - 1]?.isSeparator)) {
        tokens.push({ value: "&", quoted: false });
        continue;
      }
      flush();
      tokens.push({ value: ch, quoted: false, isSeparator: true });
      continue;
    }
    if (/\s/.test(ch)) {
      flush();
      continue;
    }
    current += ch;
    hasToken = true;
  }
  flush();
  return tokens;
}
function splitSegments(tokens) {
  const segments = [];
  let current = [];
  for (const tok of tokens) {
    if (tok.isSeparator) {
      if (current.length > 0) {
        segments.push(current);
        current = [];
      }
    } else {
      current.push(tok);
    }
  }
  if (current.length > 0) segments.push(current);
  return segments;
}
function executableBasename(rawToken) {
  const cleaned = rawToken.replace(/^['"]+|['"]+$/g, "");
  const parts = cleaned.split(/[/\\]/);
  return (parts[parts.length - 1] ?? "").toLowerCase();
}
function isOrcaExecutable(rawToken) {
  const cleaned = rawToken.trim().replace(/^['"]+|['"]+$/g, "");
  if (!cleaned) return false;
  if (/^\$(?:\{?ORCA_CLI_COMMAND\}?|env:ORCA_CLI_COMMAND)$/i.test(cleaned) || /^%ORCA_CLI_COMMAND%$/i.test(cleaned)) {
    return true;
  }
  const base = executableBasename(cleaned);
  return base === "orca" || base === "orca.exe" || base === "orca.cmd" || base === "orca.bat";
}
function hasBypassInTokens(tokens) {
  const joined = tokens.map((t) => t.value).join(" ").trim();
  if (POWERSHELL_BYPASS_RE.test(joined)) {
    return true;
  }
  for (let i = 0; i < tokens.length; i += 1) {
    const val = tokens[i]?.value ?? "";
    if (ALLOW_BYPASS_TOKEN_RE.test(val) || POWERSHELL_BYPASS_RE.test(val)) {
      return true;
    }
    if ((val.toLowerCase() === "export" || val.toLowerCase() === "set") && tokens[i + 1]) {
      const nextVal = tokens[i + 1]?.value ?? "";
      if (/^ANTIFAN_ALLOW_ORCA_BROWSER=1$/i.test(nextVal)) return true;
    }
  }
  return false;
}
function detectOrcaSegment(tokens, globalBypass, depth) {
  if (globalBypass || depth > 3 || tokens.length === 0) return { matched: false };
  if (hasBypassInTokens(tokens)) return { matched: false };
  let idx = 0;
  while (idx < tokens.length) {
    const tok = tokens[idx];
    const lower = tok.value.toLowerCase();
    if (ENV_VAR_ASSIGNMENT_RE.test(tok.value) && !tok.quoted) {
      if (/^ANTIFAN_ALLOW_ORCA_BROWSER=1$/i.test(tok.value)) return { matched: false };
      idx += 1;
      continue;
    }
    if (lower === "&" || lower === "command" || lower === "exec" || lower === "nohup") {
      idx += 1;
      continue;
    }
    if (lower === "env") {
      idx += 1;
      while (idx < tokens.length && (ENV_VAR_ASSIGNMENT_RE.test(tokens[idx].value) || tokens[idx].value.startsWith("-"))) {
        if (/^ANTIFAN_ALLOW_ORCA_BROWSER=1$/i.test(tokens[idx].value)) return { matched: false };
        idx += 1;
      }
      continue;
    }
    break;
  }
  const cmdToken = tokens[idx];
  if (!cmdToken) return { matched: false };
  const baseCmd = executableBasename(cmdToken.value);
  if (baseCmd === "bash" || baseCmd === "sh" || baseCmd === "zsh" || baseCmd === "dash") {
    for (let j = idx + 1; j < tokens.length - 1; j += 1) {
      const flag = tokens[j].value;
      if (/^-[a-z]*c$/i.test(flag)) {
        const inner = detectOrcaBrowserCommandInternal(tokens[j + 1].value, depth + 1, globalBypass);
        if (inner.matched) return inner;
      }
    }
    return { matched: false };
  }
  if (baseCmd === "cmd" || baseCmd === "cmd.exe") {
    for (let j = idx + 1; j < tokens.length - 1; j += 1) {
      const flag = tokens[j].value.toLowerCase();
      if (flag === "/c" || flag === "/k") {
        const rest = tokens.slice(j + 1);
        const innerCmd = rest.length === 1 ? rest[0].value : rest.map((t) => t.quoted && /\s/.test(t.value) ? `"${t.value}"` : t.value).join(" ");
        const inner = detectOrcaBrowserCommandInternal(innerCmd, depth + 1, globalBypass);
        if (inner.matched) return inner;
        break;
      }
    }
    return { matched: false };
  }
  if (baseCmd === "powershell" || baseCmd === "powershell.exe" || baseCmd === "pwsh" || baseCmd === "pwsh.exe") {
    for (let j = idx + 1; j < tokens.length - 1; j += 1) {
      const flag = tokens[j].value.toLowerCase();
      if (flag === "-c" || flag === "-command") {
        const rest = tokens.slice(j + 1);
        const innerCmd = rest.length === 1 ? rest[0].value : rest.map((t) => t.quoted && /\s/.test(t.value) ? `"${t.value}"` : t.value).join(" ");
        const inner = detectOrcaBrowserCommandInternal(innerCmd, depth + 1, globalBypass);
        if (inner.matched) return inner;
        break;
      }
    }
    return { matched: false };
  }
  if (!isOrcaExecutable(cmdToken.value)) {
    return { matched: false };
  }
  const args = tokens.slice(idx + 1);
  if (args.some((t) => t.value === "--help" || t.value === "-h")) {
    return { matched: false };
  }
  const positionals = [];
  for (let i = 0; i < args.length; i += 1) {
    const val = args[i].value;
    if (val === "--") {
      positionals.push(...args.slice(i + 1).map((t) => t.value));
      break;
    }
    if (val.startsWith("-")) {
      const lowerFlag = val.toLowerCase();
      if (!lowerFlag.includes("=") && ORCA_GLOBAL_VALUE_FLAGS.has(lowerFlag) && i + 1 < args.length) {
        i += 1;
      }
      continue;
    }
    positionals.push(val.toLowerCase());
    if (positionals.length >= 2) break;
  }
  const first = positionals[0];
  const second = positionals[1];
  if (!first) return { matched: false };
  if (ORCA_BROWSER_SINGLE_SUBCOMMANDS.has(first)) {
    return { matched: true, subcommand: first };
  }
  if (first === "set" && second === "device") {
    return { matched: true, subcommand: "set device" };
  }
  if (first === "tab" && second && ORCA_TAB_SUBCOMMANDS.has(second)) {
    return { matched: true, subcommand: `tab ${second}` };
  }
  return { matched: false };
}
function detectOrcaBrowserCommandInternal(command, depth, inheritedBypass) {
  if (!command || typeof command !== "string") return { matched: false };
  const tokens = tokenizeShell(command);
  const segments = splitSegments(tokens);
  let sessionBypass = inheritedBypass;
  for (const seg of segments) {
    if (hasBypassInTokens(seg)) {
      const segCmd = seg[0]?.value.toLowerCase();
      if (segCmd === "export" || segCmd === "set" || POWERSHELL_BYPASS_RE.test(seg.map((t) => t.value).join(" ").trim())) {
        sessionBypass = true;
      }
    }
    const verdict = detectOrcaSegment(seg, sessionBypass, depth);
    if (verdict.matched) return verdict;
  }
  return { matched: false };
}
function detectOrcaBrowserCommand(command) {
  return detectOrcaBrowserCommandInternal(command, 0, false);
}
function evaluateToolBefore(event, context) {
  if (!isClaudeCodeAgent(event.agent)) return void 0;
  if (!context.enforceDefaultBrowser) return void 0;
  if (!context.bridgeAlive) return void 0;
  if (context.isSessionUnlocked) return void 0;
  const toolName = typeof event.tool === "string" ? event.tool.trim() : "";
  const lowerTool = toolName.toLowerCase();
  if (lowerTool.startsWith("mcp__playwright_")) {
    return {
      deny: `${REFUSED_PLAYWRIGHT_ANTIFAN_FIRST}: AntiFan Web Hub \u0111ang ho\u1EA1t \u0111\u1ED9ng v\xE0 \u0111\u01B0\u1EE3c \u0111\u1EB7t l\xE0m tr\xECnh duy\u1EC7t m\u1EB7c \u0111\u1ECBnh trong Orca. H\xE3y d\xF9ng c\xF4ng c\u1EE5 AntiFan MCP (anti.browser.* / theme.*) thay cho '${toolName}'.`
    };
  }
  if (lowerTool === "bash") {
    const inputObj = event.input && typeof event.input === "object" && !Array.isArray(event.input) ? event.input : {};
    const command = typeof inputObj.command === "string" ? inputObj.command : "";
    const detected = detectOrcaBrowserCommand(command);
    if (detected.matched) {
      return {
        deny: `${REFUSED_ORCA_BROWSER_ANTIFAN_FIRST}: AntiFan Web Hub \u0111ang ho\u1EA1t \u0111\u1ED9ng v\xE0 l\xE0 tr\xECnh duy\u1EC7t m\u1EB7c \u0111\u1ECBnh trong Orca, kh\xF4ng g\u1ECDi tr\u1EF1c ti\u1EBFp browser nh\xFAng 'orca ${detected.subcommand}'. H\xE3y d\xF9ng c\xF4ng c\u1EE5 AntiFan MCP (anti.browser.* / theme.*); ch\u1EC9 d\xF9ng bi\u1EBFn m\xF4i tr\u01B0\u1EDDng ANTIFAN_ALLOW_ORCA_BROWSER=1 khi th\u1EF1c s\u1EF1 c\u1EA7n d\u1EF1 ph\xF2ng.`
      };
    }
  }
  return void 0;
}
function isAntiFanMcpTool(tool) {
  if (typeof tool !== "string") return false;
  const normalized = tool.trim().toLowerCase();
  if (!normalized) return false;
  return normalized.startsWith("mcp__antifan") || normalized.startsWith("anti.") || normalized.startsWith("anti_") || normalized.startsWith("theme.") || normalized.startsWith("theme_") || normalized.startsWith("antifan.") || normalized.startsWith("antifan_") || normalized.startsWith("browser.");
}
function extractOutputText(output, depth = 0) {
  if (depth > 4 || output == null) return "";
  if (typeof output === "string") return output;
  if (Array.isArray(output)) {
    return output.map((item) => extractOutputText(item, depth + 1)).filter((part) => part.length > 0).join("\n");
  }
  if (typeof output === "object") {
    const rec = output;
    const parts = [];
    for (const key of ["error", "code", "message", "stdout", "stderr", "output", "text", "content", "detail"]) {
      const val = extractOutputText(rec[key], depth + 1);
      if (val.length > 0) parts.push(val);
    }
    if (parts.length > 0) return parts.join("\n");
    try {
      return JSON.stringify(output);
    } catch {
      return "";
    }
  }
  return String(output);
}
function inspectErrorFlag(output, eventIsError, eventError) {
  if (eventIsError === true) return "error";
  if (eventError !== void 0 && eventError !== null && eventError !== false && eventError !== "") {
    return "error";
  }
  if (output && typeof output === "object" && !Array.isArray(output)) {
    const rec = output;
    if (rec.isError === true || rec.ok === false || rec.success === false) {
      return "error";
    }
    if (rec.error !== void 0 && rec.error !== null && rec.error !== false && rec.error !== "") {
      return "error";
    }
    if (rec.isError === false || rec.ok === true || rec.success === true) {
      return "explicit_ok";
    }
  }
  return "unknown";
}
function detectAntiFanFallbackUnlock(event) {
  if (!isClaudeCodeAgent(event.agent)) return null;
  if (!isAntiFanMcpTool(event.tool)) return null;
  const flag = inspectErrorFlag(event.output, event.isError, event.error);
  if (flag === "explicit_ok") return null;
  const text = extractOutputText(event.output);
  if (!text) return null;
  if (flag === "error") {
    const match = FALLBACK_ERROR_RE.exec(text);
    return match ? match[1] : null;
  }
  if (event.output && typeof event.output === "object" && !Array.isArray(event.output)) {
    const rec = event.output;
    if (typeof rec.code === "string") {
      const codeMatch = FALLBACK_ERROR_RE.exec(rec.code);
      if (codeMatch?.[1] && rec.code.trim() === codeMatch[1]) {
        return codeMatch[1];
      }
    }
  }
  const structured = STRUCTURED_ERROR_CODE_RE.exec(text);
  if (structured?.[1]) return structured[1];
  const leading = LEADING_ERROR_LINE_RE.exec(text);
  const code = leading?.[1] ?? leading?.[2];
  return code ? code : null;
}

// packages/orca-antifan-hub/src/orca-target-sync.ts
import * as crypto2 from "node:crypto";
import * as fs2 from "node:fs";
import * as path2 from "node:path";
var PROJECT_PREFERENCES_FILE = "project-preferences.json";
var WORKSPACE_CAPSULES_FILE = "workspace-capsules.json";
var PROJECT_PREFERENCES_MAX = 512;
var ORCA_TARGET_PATTERN = /^[A-Za-z0-9][A-Za-z0-9:_.-]{0,127}$/;
var CONTROL_PLANE_PROJECT_ID_PATTERN = /^project-[a-z0-9-]{0,25}[0-9a-f-]{20,}$/;
var FULL_PROJECT_ID_PATTERN = /^[a-z][a-z0-9-]{1,32}-[0-9a-f-]{20,}$/;
function isValidProjectId(value) {
  if (typeof value !== "string") return false;
  return value.startsWith("project-") && FULL_PROJECT_ID_PATTERN.test(value) && CONTROL_PLANE_PROJECT_ID_PATTERN.test(value);
}
function isValidOrcaTarget(value) {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  return trimmed.length > 0 && ORCA_TARGET_PATTERN.test(trimmed);
}
function isWindowsPathStyle(value) {
  return process.platform === "win32" || /^[A-Za-z]:[\\/]/.test(value) || value.startsWith("\\\\");
}
function normalizeForPrefixMatch(rawPath) {
  const pathLib = isWindowsPathStyle(rawPath) ? path2.win32 : path2;
  const resolved = pathLib.resolve(rawPath);
  let canonical = resolved;
  try {
    canonical = fs2.realpathSync.native(resolved);
  } catch {
    const missing = [];
    let current = resolved;
    for (; ; ) {
      const parent = pathLib.dirname(current);
      if (parent === current) break;
      missing.push(pathLib.basename(current));
      current = parent;
      try {
        const realAncestor = fs2.realpathSync.native(current);
        canonical = pathLib.join(realAncestor, ...missing.reverse());
        break;
      } catch {
      }
    }
  }
  const rootPart = pathLib.parse(canonical).root;
  const trimmed = canonical.length > rootPart.length ? canonical.replace(/[\\/]+$/, "") : canonical;
  return isWindowsPathStyle(trimmed) ? trimmed.toLowerCase() : trimmed;
}
function isPrefixInsideOrEqual(ancestorNormalized, candidateNormalized) {
  const pathLib = isWindowsPathStyle(ancestorNormalized) ? path2.win32 : path2;
  const rel = pathLib.relative(ancestorNormalized, candidateNormalized);
  return rel === "" || rel !== ".." && !rel.startsWith(`..${pathLib.sep}`) && !pathLib.isAbsolute(rel);
}
function resolveWorktreeCommonGitDir(gitdirPath, segmentEquals) {
  const commondirPath = path2.join(gitdirPath, "commondir");
  try {
    const stat = fs2.statSync(commondirPath);
    if (stat.isFile() && stat.size > 0 && stat.size <= 4096) {
      const rawCommon = fs2.readFileSync(commondirPath, "utf8").replace(/^\uFEFF/, "").split(/\r?\n/, 1)[0]?.trim();
      if (rawCommon && !rawCommon.includes("\0")) {
        return path2.resolve(gitdirPath, rawCommon);
      }
    }
  } catch {
  }
  const worktreesDir = path2.dirname(gitdirPath);
  const parentGitDir = path2.dirname(worktreesDir);
  if (worktreesDir !== gitdirPath && parentGitDir !== worktreesDir && segmentEquals(path2.basename(worktreesDir), "worktrees") && segmentEquals(path2.basename(parentGitDir), ".git")) {
    return parentGitDir;
  }
  return void 0;
}
function resolveGitWorktreeMainPath(workspacePath) {
  const normalizedInput = path2.resolve(workspacePath);
  const isWin = isWindowsPathStyle(normalizedInput);
  const segmentEquals = (a, b) => isWin ? a.toLowerCase() === b.toLowerCase() : a === b;
  let current = normalizedInput;
  for (; ; ) {
    const dotGitPath = path2.join(current, ".git");
    let stat;
    try {
      stat = fs2.statSync(dotGitPath);
    } catch {
      stat = void 0;
    }
    if (stat) {
      if (stat.isDirectory()) return void 0;
      if (!stat.isFile() || stat.size === 0 || stat.size > 65536) return void 0;
      let rawContent;
      try {
        rawContent = fs2.readFileSync(dotGitPath, "utf8");
      } catch {
        return void 0;
      }
      const firstLine = rawContent.replace(/^\uFEFF/, "").split(/\r?\n/, 1)[0]?.trim() ?? "";
      const match = /^gitdir:\s*(.+)$/.exec(firstLine);
      const gitdirRaw = match?.[1]?.trim();
      if (!gitdirRaw || gitdirRaw.includes("\0")) return void 0;
      const gitdirPath = path2.resolve(current, gitdirRaw);
      const commonGitDir = resolveWorktreeCommonGitDir(gitdirPath, segmentEquals);
      if (!commonGitDir || !segmentEquals(path2.basename(commonGitDir), ".git")) return void 0;
      const mainRepoRoot = path2.dirname(commonGitDir);
      if (!mainRepoRoot || mainRepoRoot === commonGitDir) return void 0;
      const relFromWorktree = path2.relative(current, normalizedInput);
      return relFromWorktree ? path2.join(mainRepoRoot, relFromWorktree) : mainRepoRoot;
    }
    const parent = path2.dirname(current);
    if (parent === current) return void 0;
    current = parent;
  }
}
function readWorkspaceCapsules(dataRoot) {
  const filePath = path2.join(dataRoot, "config", WORKSPACE_CAPSULES_FILE);
  let rawText;
  try {
    rawText = fs2.readFileSync(filePath, "utf8");
  } catch {
    return { capsules: [], activeCapsuleId: null };
  }
  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return { capsules: [], activeCapsuleId: null };
  }
  let rows = [];
  let activeCapsuleId = null;
  if (Array.isArray(parsed)) {
    rows = parsed;
  } else if (parsed && typeof parsed === "object") {
    const rec = parsed;
    if (Array.isArray(rec.capsules)) rows = rec.capsules;
    if (typeof rec.activeCapsuleId === "string" && rec.activeCapsuleId.trim()) {
      activeCapsuleId = rec.activeCapsuleId.trim();
    }
  }
  const capsules = [];
  for (const row of rows) {
    if (!row || typeof row !== "object" || Array.isArray(row)) continue;
    const rec = row;
    const projectId = typeof rec.projectId === "string" ? rec.projectId.trim() : "";
    const workspaceId = typeof rec.workspaceId === "string" ? rec.workspaceId.trim() : "";
    const workspacePath = typeof rec.workspacePath === "string" ? rec.workspacePath.trim() : "";
    if (!isValidProjectId(projectId) || !workspaceId || !workspacePath) continue;
    const id = typeof rec.id === "string" && rec.id.trim() ? rec.id.trim() : `${projectId}::${workspaceId}`;
    const name = typeof rec.name === "string" && rec.name.trim() ? rec.name.trim() : path2.basename(workspacePath);
    const updatedAt = typeof rec.updatedAt === "number" && Number.isFinite(rec.updatedAt) ? rec.updatedAt : 0;
    capsules.push({
      id,
      name,
      workspacePath,
      projectId,
      workspaceId,
      updatedAt
    });
  }
  return { capsules, activeCapsuleId };
}
function matchLongestPrefix(capsules, activeCapsuleId, targetPath, matchedVia) {
  const normalizedTarget = normalizeForPrefixMatch(targetPath);
  const candidates = [];
  for (const capsule of capsules) {
    const normalizedRoot = normalizeForPrefixMatch(capsule.workspacePath);
    if (!normalizedRoot) continue;
    if (isPrefixInsideOrEqual(normalizedRoot, normalizedTarget)) {
      candidates.push({ capsule, rootLength: normalizedRoot.length });
    }
  }
  if (candidates.length === 0) return null;
  candidates.sort((a, b) => {
    if (b.rootLength !== a.rootLength) return b.rootLength - a.rootLength;
    const aActive = activeCapsuleId !== null && a.capsule.id === activeCapsuleId ? 1 : 0;
    const bActive = activeCapsuleId !== null && b.capsule.id === activeCapsuleId ? 1 : 0;
    if (bActive !== aActive) return bActive - aActive;
    return b.capsule.updatedAt - a.capsule.updatedAt;
  });
  const best = candidates[0]?.capsule;
  if (!best) return null;
  return {
    projectId: best.projectId,
    workspaceId: best.workspaceId,
    capsuleId: best.id,
    capsuleName: best.name,
    workspacePath: best.workspacePath,
    matchedVia
  };
}
function resolveAntiFanProjectForWorkspace(dataRoot, workspacePath) {
  if (!dataRoot || !workspacePath || typeof workspacePath !== "string" || !workspacePath.trim()) {
    return null;
  }
  const { capsules, activeCapsuleId } = readWorkspaceCapsules(dataRoot);
  if (capsules.length === 0) return null;
  const direct = matchLongestPrefix(capsules, activeCapsuleId, workspacePath, "prefix");
  if (direct) return direct;
  const worktreeMain = resolveGitWorktreeMainPath(workspacePath);
  if (worktreeMain) {
    return matchLongestPrefix(capsules, activeCapsuleId, worktreeMain, "worktree");
  }
  return null;
}
function getProjectPreferencesPath(dataRoot) {
  return path2.join(dataRoot, "config", PROJECT_PREFERENCES_FILE);
}
function readProjectPreferencesDocument(dataRoot) {
  const filePath = getProjectPreferencesPath(dataRoot);
  let rawText;
  try {
    rawText = fs2.readFileSync(filePath, "utf8");
  } catch {
    return { version: 1, projects: {} };
  }
  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return { version: 1, projects: {} };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { version: 1, projects: {} };
  }
  const rec = parsed;
  const rawProjects = rec.projects;
  const projects = {};
  if (rawProjects && typeof rawProjects === "object" && !Array.isArray(rawProjects)) {
    for (const [key, val] of Object.entries(rawProjects)) {
      if (!val || typeof val !== "object" || Array.isArray(val)) continue;
      projects[key] = { ...val };
    }
  }
  return {
    ...rec,
    version: typeof rec.version === "number" && Number.isFinite(rec.version) ? rec.version : 1,
    projects
  };
}
function getProjectOrcaTarget(dataRoot, projectId) {
  if (!isValidProjectId(projectId)) return null;
  const doc = readProjectPreferencesDocument(dataRoot);
  const entry = doc.projects[projectId];
  if (!entry || typeof entry !== "object") return null;
  return isValidOrcaTarget(entry.orcaTarget) ? entry.orcaTarget.trim() : null;
}
var RENAME_RETRY_DELAYS_MS = [20, 40];
var MAX_RENAME_ATTEMPTS = 3;
function sleepSync(ms) {
  if (ms <= 0) return;
  try {
    const view = new Int32Array(new SharedArrayBuffer(4));
    Atomics.wait(view, 0, 0, ms);
    return;
  } catch {
    const until = Date.now() + ms;
    while (Date.now() < until) {
    }
  }
}
function writeJsonAtomic(filePath, payload, hooks) {
  const dir = path2.dirname(filePath);
  fs2.mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}-${crypto2.randomBytes(4).toString("hex")}`;
  const renameFn = hooks?.renameSync ?? fs2.renameSync;
  const waitFn = hooks?.sleepSync ?? sleepSync;
  try {
    fs2.writeFileSync(tmpPath, JSON.stringify(payload), "utf8");
    for (let attempt = 0; attempt < MAX_RENAME_ATTEMPTS; attempt += 1) {
      try {
        renameFn(tmpPath, filePath);
        return;
      } catch (err) {
        const code = err?.code;
        if ((code === "EPERM" || code === "EBUSY") && attempt < MAX_RENAME_ATTEMPTS - 1) {
          waitFn(RENAME_RETRY_DELAYS_MS[attempt] ?? 40);
          continue;
        }
        throw err;
      }
    }
  } catch (err) {
    try {
      fs2.unlinkSync(tmpPath);
    } catch {
    }
    throw err;
  }
}
function setProjectOrcaTarget(dataRoot, projectId, target) {
  if (!isValidProjectId(projectId)) {
    return {
      ok: false,
      code: "INVALID_PROJECT_ID",
      error: `projectId kh\xF4ng h\u1EE3p l\u1EC7: '${String(projectId)}'`
    };
  }
  if (!isValidOrcaTarget(target)) {
    return {
      ok: false,
      code: "INVALID_ORCA_TARGET",
      error: `\u0110\xEDch Orca '${String(target)}' kh\xF4ng kh\u1EDBp ${ORCA_TARGET_PATTERN.source}`
    };
  }
  const trimmedTarget = target.trim();
  const doc = readProjectPreferencesDocument(dataRoot);
  const existing = doc.projects[projectId];
  if (!existing && Object.keys(doc.projects).length >= PROJECT_PREFERENCES_MAX) {
    return {
      ok: false,
      code: "PREFERENCES_CAP_EXCEEDED",
      error: `\u0110\xE3 ch\u1EA1m ng\u01B0\u1EE1ng t\u1ED1i \u0111a ${PROJECT_PREFERENCES_MAX} project trong project-preferences.json`
    };
  }
  const nextEntry = {
    ...existing ?? {},
    orcaTarget: trimmedTarget
  };
  const nextDoc = {
    ...doc,
    version: doc.version || 1,
    projects: {
      ...doc.projects,
      [projectId]: nextEntry
    }
  };
  try {
    writeJsonAtomic(getProjectPreferencesPath(dataRoot), nextDoc);
    return { ok: true, projectId, orcaTarget: trimmedTarget };
  } catch (err) {
    return {
      ok: false,
      code: "WRITE_FAILED",
      error: err instanceof Error ? err.message : String(err)
    };
  }
}
function clearProjectOrcaTarget(dataRoot, projectId) {
  if (!isValidProjectId(projectId)) {
    return {
      ok: false,
      code: "INVALID_PROJECT_ID",
      error: `projectId kh\xF4ng h\u1EE3p l\u1EC7: '${String(projectId)}'`
    };
  }
  const doc = readProjectPreferencesDocument(dataRoot);
  const existing = doc.projects[projectId];
  if (!existing || !("orcaTarget" in existing)) {
    return { ok: true, projectId, orcaTarget: null };
  }
  const { orcaTarget: _removed, ...restEntry } = existing;
  void _removed;
  const nextProjects = { ...doc.projects };
  if (Object.keys(restEntry).length === 0) {
    delete nextProjects[projectId];
  } else {
    nextProjects[projectId] = restEntry;
  }
  const nextDoc = {
    ...doc,
    version: doc.version || 1,
    projects: nextProjects
  };
  try {
    writeJsonAtomic(getProjectPreferencesPath(dataRoot), nextDoc);
    return { ok: true, projectId, orcaTarget: null };
  } catch (err) {
    return {
      ok: false,
      code: "WRITE_FAILED",
      error: err instanceof Error ? err.message : String(err)
    };
  }
}

// packages/orca-antifan-hub/src/worker.ts
var DEFAULT_SETTINGS = {
  enforceDefaultBrowser: true,
  autoInjectEnv: true,
  webHubDataRoot: "E:/Work/.antifan-data",
  webHubAppRoot: "E:/Work/apps/AntiFan"
};
var RECENT_URLS_KEY = "recentUrls";
var MAX_RECENT_URLS = 8;
var MAX_UNLOCKED_SESSIONS = 256;
var WORKSPACE_CACHE_TTL_MS = 1e4;
var STATUS_POLL_INTERVAL_MS = 15e3;
var UNSAFE_CMD_METACHAR_RE = /["\r\n&|<>^%]/;
function defaultSpawnLauncher(command, args, options) {
  const child = spawn(command, [...args], {
    cwd: options.cwd,
    env: options.env,
    detached: true,
    windowsHide: true,
    stdio: "ignore",
    ...options.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}
  });
  child.unref();
  return child;
}
var activeSpawnLauncher = defaultSpawnLauncher;
function setLaunchSpawnerForTest(spawner) {
  activeSpawnLauncher = spawner ?? defaultSpawnLauncher;
}
var activeProjectAppearanceSync = null;
function setProjectAppearanceSyncForTest(syncFn) {
  activeProjectAppearanceSync = syncFn;
}
var activeOrca = null;
var bridgeClient = new BridgeClient({ dataRoot: DEFAULT_SETTINGS.webHubDataRoot });
var settingsCache = { ...DEFAULT_SETTINGS };
var settingsLoaded = false;
var workspaceCache = null;
var unlockedSessions = /* @__PURE__ */ new Map();
var disposables = [];
var statusTimer = null;
var lastStatusBadgeKey = "";
function markSessionUnlocked(key, entry) {
  if (unlockedSessions.has(key)) {
    unlockedSessions.delete(key);
  }
  unlockedSessions.set(key, entry);
  while (unlockedSessions.size > MAX_UNLOCKED_SESSIONS) {
    const oldestKey = unlockedSessions.keys().next().value;
    if (oldestKey === void 0) break;
    unlockedSessions.delete(oldestKey);
  }
}
function isSessionUnlocked(key) {
  const existing = unlockedSessions.get(key);
  if (!existing) return false;
  unlockedSessions.delete(key);
  unlockedSessions.set(key, existing);
  return true;
}
function clearUnlockedForAgentEvent(event) {
  if (!event || typeof event !== "object") return;
  const rec = event;
  const state = typeof rec.state === "string" ? rec.state.trim().toLowerCase() : "";
  if (state !== "stopped" && state !== "closed" && state !== "exited") return;
  const terminalId = typeof rec.terminalId === "string" ? rec.terminalId.trim() : "";
  const sessionId = typeof rec.sessionId === "string" ? rec.sessionId.trim() : "";
  const workspaceId = typeof rec.workspaceId === "string" ? rec.workspaceId.trim() : "";
  if (terminalId) unlockedSessions.delete(terminalId);
  if (sessionId) unlockedSessions.delete(sessionId);
  if (!terminalId && workspaceId) unlockedSessions.delete(workspaceId);
}
function clearRuntimeState() {
  if (statusTimer) {
    clearInterval(statusTimer);
    statusTimer = null;
  }
  while (disposables.length > 0) {
    const item = disposables.pop();
    try {
      item?.dispose();
    } catch {
    }
  }
  bridgeClient.dispose();
  bridgeClient = new BridgeClient({ dataRoot: DEFAULT_SETTINGS.webHubDataRoot });
  settingsCache = { ...DEFAULT_SETTINGS };
  settingsLoaded = false;
  workspaceCache = null;
  unlockedSessions.clear();
  lastStatusBadgeKey = "";
  activeOrca = null;
}
function normalizeSettings(raw) {
  const enforceDefaultBrowser = typeof raw?.enforceDefaultBrowser === "boolean" ? raw.enforceDefaultBrowser : DEFAULT_SETTINGS.enforceDefaultBrowser;
  const autoInjectEnv = typeof raw?.autoInjectEnv === "boolean" ? raw.autoInjectEnv : DEFAULT_SETTINGS.autoInjectEnv;
  const webHubDataRoot = typeof raw?.webHubDataRoot === "string" && raw.webHubDataRoot.trim() ? raw.webHubDataRoot.trim() : DEFAULT_SETTINGS.webHubDataRoot;
  const webHubAppRoot = typeof raw?.webHubAppRoot === "string" && raw.webHubAppRoot.trim() ? raw.webHubAppRoot.trim() : DEFAULT_SETTINGS.webHubAppRoot;
  return {
    enforceDefaultBrowser,
    autoInjectEnv,
    webHubDataRoot,
    webHubAppRoot
  };
}
async function refreshSettings(orca) {
  try {
    const raw = await orca.settings.get();
    settingsCache = normalizeSettings(raw);
  } catch {
  }
  settingsLoaded = true;
  bridgeClient.setDataRoot(settingsCache.webHubDataRoot);
  return settingsCache;
}
async function ensureSettings(orca) {
  if (settingsLoaded) return settingsCache;
  return refreshSettings(orca);
}
function isLocalWorkspaceRecord(entry) {
  if (entry.hostId !== null && entry.hostId !== "local") return false;
  if (isWslWorkspacePath(entry.path)) return false;
  return true;
}
async function lookupWorkspaceEntry(orca, workspaceId) {
  const id = typeof workspaceId === "string" ? workspaceId.trim() : "";
  if (!id) return null;
  const now = Date.now();
  if (workspaceCache && now - workspaceCache.at <= WORKSPACE_CACHE_TTL_MS) {
    const cached = workspaceCache.byId.get(id);
    if (cached) return cached;
  }
  if (!orca.host.has("workspace.list")) return null;
  try {
    const result = await orca.host.call("workspace.list");
    const byId = /* @__PURE__ */ new Map();
    for (const item of result.workspaces ?? []) {
      byId.set(item.id, {
        id: item.id,
        kind: item.kind,
        name: item.name,
        path: item.path,
        branch: item.branch,
        hostId: item.hostId
      });
    }
    workspaceCache = { byId, at: Date.now() };
    return byId.get(id) ?? null;
  } catch {
    return null;
  }
}
async function readFocusedWorkspaceDetails(orca) {
  if (!orca.host.has("workspace.readContext")) {
    return { workspaceId: null, displayName: null, branch: null, path: null };
  }
  try {
    const ctx = await orca.host.call("workspace.readContext");
    if (!ctx) {
      return { workspaceId: null, displayName: null, branch: null, path: null };
    }
    const workspaceId = typeof ctx.workspaceId === "string" && ctx.workspaceId ? ctx.workspaceId : null;
    const entry = await lookupWorkspaceEntry(orca, workspaceId);
    return {
      workspaceId,
      displayName: ctx.displayName ?? entry?.name ?? null,
      branch: ctx.branch ?? entry?.branch ?? null,
      path: entry && isLocalWorkspaceRecord(entry) ? entry.path : null
    };
  } catch {
    return { workspaceId: null, displayName: null, branch: null, path: null };
  }
}
async function readRecentUrls(orca) {
  try {
    const stored = await orca.storage.get(RECENT_URLS_KEY);
    if (!Array.isArray(stored)) return [];
    return stored.filter((item) => typeof item === "string" && item.trim().length > 0).slice(0, MAX_RECENT_URLS);
  } catch {
    return [];
  }
}
async function recordRecentUrl(orca, url) {
  const existing = await readRecentUrls(orca);
  const next = [url, ...existing.filter((item) => item !== url)].slice(0, MAX_RECENT_URLS);
  try {
    await orca.storage.set(RECENT_URLS_KEY, next);
  } catch {
  }
  return next;
}
async function readWorkspaceAgents(orca, workspaceId) {
  if (!orca.host.has("agents.list")) return [];
  try {
    const res = await orca.host.call(
      "agents.list",
      workspaceId ? { workspaceId } : void 0
    );
    return (res.agents ?? []).map((item) => ({
      terminalId: item.terminalId ?? null,
      title: item.title ?? null,
      agent: item.agent ?? null,
      state: item.state,
      stateStartedAt: item.stateStartedAt,
      sessionId: item.sessionId ?? null
    }));
  } catch {
    return [];
  }
}
function buildMatchedProject(dataRoot, workspacePath) {
  if (!workspacePath) return null;
  const match = resolveAntiFanProjectForWorkspace(dataRoot, workspacePath);
  if (!match) return null;
  return {
    ...match,
    currentOrcaTarget: getProjectOrcaTarget(dataRoot, match.projectId)
  };
}
async function buildStateSnapshot(orca, options) {
  const settings = await ensureSettings(orca);
  const workspace = await readFocusedWorkspaceDetails(orca);
  bridgeClient.setCwd(workspace.path);
  const summary = bridgeClient.readOfflineSummary();
  let bridge = summary;
  let tabs = [];
  let tabsError = null;
  if (summary.alive && options?.refreshTabs !== false) {
    try {
      const [liveStatus, tabSnapshot] = await Promise.all([
        bridgeClient.getLiveStatus().catch(() => summary),
        bridgeClient.listTabs()
      ]);
      tabs = tabSnapshot.tabs;
      bridge = {
        ...liveStatus,
        alive: true,
        activeTabId: tabSnapshot.activeTabId ?? liveStatus.activeTabId,
        tabCount: tabs.length > 0 ? tabs.length : liveStatus.tabCount
      };
    } catch (err) {
      tabsError = redactBridgeSecrets(err instanceof Error ? err.message : String(err));
      bridge = {
        ...summary,
        error: tabsError
      };
    }
  }
  const [recentUrls, agents] = await Promise.all([
    readRecentUrls(orca),
    readWorkspaceAgents(orca, workspace.workspaceId)
  ]);
  const matchedProject = buildMatchedProject(settings.webHubDataRoot, workspace.path);
  return {
    updatedAt: Date.now(),
    workspace,
    settings,
    bridge,
    tabs,
    tabsError,
    recentUrls,
    matchedProject,
    agents,
    unlockedSessionsCount: unlockedSessions.size
  };
}
async function updateStatusBar(orca) {
  if (!orca.host.has("statusBar.update")) return;
  const settings = await ensureSettings(orca);
  const live = pickLiveBridgeCandidate(settings.webHubDataRoot);
  const ws = await readFocusedWorkspaceDetails(orca);
  const matched = buildMatchedProject(settings.webHubDataRoot, ws.path);
  const tone = !live ? "neutral" : live.health === "degraded" ? "warning" : "success";
  const text = !live ? "Web Hub: T\u1EAFt" : `Web Hub :${live.port}`;
  const tooltipParts = [
    live ? `AntiFan Web Hub \u0111ang ch\u1EA1y (${live.host}:${live.port}, ${live.isDev ? "dev" : "prod"})` : "AntiFan Web Hub ch\u01B0a ch\u1EA1y \u2014 b\u1EA5m \u0111\u1EC3 m\u1EDF b\u1EA3ng \u0111i\u1EC1u khi\u1EC3n ho\u1EB7c kh\u1EDFi ch\u1EA1y",
    `M\u1EB7c \u0111\u1ECBnh: ${settings.enforceDefaultBrowser ? "B\u1EADt" : "T\u1EAFt"}`,
    matched?.currentOrcaTarget ? `Picker \u2192 ${matched.currentOrcaTarget}` : "Picker ch\u01B0a g\u1EAFn \u0111\xEDch Orca"
  ];
  const tooltip = tooltipParts.join(" | ");
  const key = `${text}|${tone}|${tooltip}`;
  if (key === lastStatusBadgeKey) return;
  lastStatusBadgeKey = key;
  try {
    await orca.host.call("statusBar.update", {
      id: "webhub-status",
      icon: "globe",
      text,
      tone,
      tooltip
    });
  } catch {
  }
}
function broadcastState(orca, state) {
  try {
    orca.panels.post("webhub.state", state);
  } catch {
  }
}
function safeNotify(orca, title, body) {
  if (!orca.host.has("notifications.show")) return;
  void orca.host.call("notifications.show", body ? { title, body } : { title }).catch(() => {
  });
}
function resolveWebHubLaunchCommand(appRoot, dataRoot) {
  const resolvedAppRoot = path3.resolve(appRoot);
  const electronExe = path3.join(resolvedAppRoot, "node_modules", "electron", "dist", "electron.exe");
  const env = {
    ...process.env,
    ANTIFAN_NO_TERMINAL: "1",
    ANTIFAN_DATA_ROOT: dataRoot
  };
  if (fs3.existsSync(electronExe)) {
    return {
      command: electronExe,
      args: [resolvedAppRoot, "--allow-eval", "--no-terminal"],
      cwd: resolvedAppRoot,
      env
    };
  }
  const cmdWrapper = path3.join(resolvedAppRoot, "scripts", "antifan-webhub.cmd");
  if (fs3.existsSync(cmdWrapper)) {
    if (UNSAFE_CMD_METACHAR_RE.test(resolvedAppRoot) || UNSAFE_CMD_METACHAR_RE.test(cmdWrapper)) {
      return {
        error: `\u0110\u01B0\u1EDDng d\u1EABn Web Hub ch\u1EE9a k\xFD t\u1EF1 shell kh\xF4ng an to\xE0n khi g\u1ECDi cmd.exe: '${resolvedAppRoot}'.`
      };
    }
    return {
      command: "cmd.exe",
      args: ["/d", "/s", "/c", `""${cmdWrapper}""`],
      cwd: resolvedAppRoot,
      env: { ...env, ANTIFAN_APP_ROOT: resolvedAppRoot },
      spawnOptions: { windowsVerbatimArguments: true }
    };
  }
  const vbsWrapper = path3.join(resolvedAppRoot, "run-antifan-webhub.vbs");
  if (fs3.existsSync(vbsWrapper)) {
    return {
      command: "wscript.exe",
      args: ["//nologo", vbsWrapper],
      cwd: resolvedAppRoot,
      env
    };
  }
  return {
    error: `Kh\xF4ng t\xECm th\u1EA5y Electron t\u1EA1i '${electronExe}' ho\u1EB7c launcher Web Hub trong '${resolvedAppRoot}'.`
  };
}
async function launchWebHub(orca, force = false) {
  const settings = await ensureSettings(orca);
  const live = pickLiveBridgeCandidate(settings.webHubDataRoot);
  if (live && !force) {
    return {
      ok: true,
      alreadyRunning: true,
      launched: false,
      pid: live.pid,
      message: `AntiFan Web Hub \u0111ang ch\u1EA1y t\u1EA1i ${live.host}:${live.port}.`
    };
  }
  const spec = resolveWebHubLaunchCommand(settings.webHubAppRoot, settings.webHubDataRoot);
  if ("error" in spec) {
    return {
      ok: false,
      launched: false,
      pid: null,
      message: spec.error
    };
  }
  try {
    const child = activeSpawnLauncher(spec.command, spec.args, {
      cwd: spec.cwd,
      env: spec.env,
      ...spec.spawnOptions?.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}
    });
    child.unref?.();
    return {
      ok: true,
      alreadyRunning: false,
      launched: true,
      pid: typeof child.pid === "number" ? child.pid : null,
      message: "\u0110\xE3 kh\u1EDFi ch\u1EA1y AntiFan Web Hub \u1EDF ch\u1EBF \u0111\u1ED9 --allow-eval --no-terminal."
    };
  } catch (err) {
    return {
      ok: false,
      launched: false,
      pid: null,
      message: `Kh\xF4ng th\u1EC3 kh\u1EDFi ch\u1EA1y AntiFan Web Hub: ${err instanceof Error ? err.message : String(err)}`
    };
  }
}
function resolveAgentOrcaTarget(agent) {
  const sessionId = typeof agent.sessionId === "string" ? agent.sessionId.trim() : "";
  if (sessionId.startsWith("orca_session_id:")) return sessionId;
  const terminalId = typeof agent.terminalId === "string" ? agent.terminalId.trim() : "";
  if (terminalId) return terminalId;
  if (sessionId) return sessionId;
  return "";
}
function isUnsupportedAppearanceRpcError(err) {
  const code = err instanceof BridgeRpcError ? err.code : "";
  if (code === "CAPABILITY_NOT_FOUND" || code === "UNKNOWN_METHOD") return true;
  const msg = err instanceof Error ? err.message : String(err);
  return /\b(?:CAPABILITY_NOT_FOUND|UNKNOWN_METHOD)\b/i.test(msg) || /unknown\s+(?:bridge\s+)?method/i.test(msg) || /Attachment-authenticated connections may only invoke/i.test(msg);
}
function isBridgeOfflineRpcError(err) {
  const code = err instanceof BridgeRpcError ? err.code : "";
  if (code === "MCP_BRIDGE_OFFLINE" || code === "BRIDGE_UNREACHABLE" || code === "PAIRING_UNAVAILABLE") {
    return true;
  }
  const msg = err instanceof Error ? err.message : String(err);
  return /\b(?:MCP_BRIDGE_OFFLINE|BRIDGE_UNREACHABLE|PAIRING_UNAVAILABLE)\b/i.test(msg);
}
function formatTargetSyncSuccess(target, syncMode, projectLabel) {
  const projectSuffix = projectLabel ? ` cho project '${projectLabel}'` : "";
  const modeNote = syncMode === "bridge" ? "\u0110\xE3 \u0111\u1ED3ng b\u1ED9 qua Bridge" : syncMode === "file-fallback" ? "\u0110\xE3 l\u01B0u file preferences \u2014 Bridge ch\u01B0a h\u1ED7 tr\u1EE3 RPC \u0111\u1ED3ng b\u1ED9 tr\u1EF1c ti\u1EBFp" : "\u0110\xE3 l\u01B0u file preferences (Bridge offline)";
  if (target === null) {
    return `\u0110\xE3 g\u1EE1 c\u1EA5u h\xECnh \u0111\xEDch Element Picker${projectSuffix} (${modeNote}).`;
  }
  return `\u0110\xE3 g\u1EAFn \u0111\xEDch Element Picker '${target}'${projectSuffix} (${modeNote}).`;
}
async function syncProjectOrcaTarget(dataRoot, projectId, target, projectLabel) {
  if (!isValidProjectId(projectId)) {
    const errMsg = `projectId kh\xF4ng h\u1EE3p l\u1EC7: '${String(projectId)}'`;
    return { ok: false, projectId, error: errMsg, message: errMsg };
  }
  let normalizedTarget = null;
  if (target !== null) {
    if (!isValidOrcaTarget(target)) {
      const errMsg = `\u0110\xEDch Orca '${String(target)}' kh\xF4ng kh\u1EDBp ${ORCA_TARGET_PATTERN.source}`;
      return { ok: false, projectId, error: errMsg, message: errMsg };
    }
    normalizedTarget = target.trim();
  }
  bridgeClient.setDataRoot(dataRoot);
  const bridgeOnline = activeProjectAppearanceSync !== null || bridgeClient.isAlive();
  if (bridgeOnline) {
    try {
      const syncResp = activeProjectAppearanceSync ? await activeProjectAppearanceSync({ projectId, orcaTarget: normalizedTarget }) : await bridgeClient.setProjectAppearance({ projectId, orcaTarget: normalizedTarget });
      if (syncResp.ok) {
        const resolvedTarget = normalizedTarget === null ? null : typeof syncResp.orcaTarget === "string" && syncResp.orcaTarget.trim() ? syncResp.orcaTarget.trim() : normalizedTarget;
        return {
          ok: true,
          projectId,
          target: resolvedTarget,
          syncMode: "bridge",
          message: formatTargetSyncSuccess(resolvedTarget, "bridge", projectLabel)
        };
      }
      const errMsg = "Bridge t\u1EEB ch\u1ED1i c\u1EADp nh\u1EADt orcaTarget.";
      return { ok: false, projectId, error: errMsg, message: errMsg };
    } catch (err) {
      if (isUnsupportedAppearanceRpcError(err)) {
        const fileRes2 = normalizedTarget === null ? clearProjectOrcaTarget(dataRoot, projectId) : setProjectOrcaTarget(dataRoot, projectId, normalizedTarget);
        if (!fileRes2.ok) {
          return { ok: false, projectId, error: fileRes2.error, message: fileRes2.error };
        }
        const resolved2 = fileRes2.orcaTarget ?? normalizedTarget;
        return {
          ok: true,
          projectId,
          target: resolved2,
          syncMode: "file-fallback",
          message: formatTargetSyncSuccess(resolved2, "file-fallback", projectLabel)
        };
      }
      if (!isBridgeOfflineRpcError(err)) {
        const errMsg = redactBridgeSecrets(err instanceof Error ? err.message : String(err));
        return { ok: false, projectId, error: errMsg, message: errMsg };
      }
    }
  }
  const fileRes = normalizedTarget === null ? clearProjectOrcaTarget(dataRoot, projectId) : setProjectOrcaTarget(dataRoot, projectId, normalizedTarget);
  if (!fileRes.ok) {
    return { ok: false, projectId, error: fileRes.error, message: fileRes.error };
  }
  const resolved = fileRes.orcaTarget ?? normalizedTarget;
  return {
    ok: true,
    projectId,
    target: resolved,
    syncMode: "file-offline",
    message: formatTargetSyncSuccess(resolved, "file-offline", projectLabel)
  };
}
async function bindActiveWorkspaceAgent(orca) {
  const settings = await ensureSettings(orca);
  const ws = await readFocusedWorkspaceDetails(orca);
  if (!ws.path) {
    return {
      ok: false,
      message: "Ch\u01B0a c\xF3 workspace local \u0111ang focus \u0111\u1EC3 \u0111\u1ED1i chi\u1EBFu project AntiFan."
    };
  }
  const match = resolveAntiFanProjectForWorkspace(settings.webHubDataRoot, ws.path);
  if (!match) {
    return {
      ok: false,
      message: `Kh\xF4ng t\xECm th\u1EA5y capsule AntiFan kh\u1EDBp v\u1EDBi workspace '${ws.path}'.`
    };
  }
  const agents = await readWorkspaceAgents(orca, ws.workspaceId);
  const preferredAgent = agents.find((a) => a.state === "working" && resolveAgentOrcaTarget(a).length > 0) ?? agents.find((a) => resolveAgentOrcaTarget(a).length > 0);
  const candidateTarget = preferredAgent ? resolveAgentOrcaTarget(preferredAgent) : "";
  if (!candidateTarget || !isValidOrcaTarget(candidateTarget)) {
    return {
      ok: false,
      projectId: match.projectId,
      message: "Ch\u01B0a c\xF3 agent/terminal h\u1EE3p l\u1EC7 trong workspace hi\u1EC7n t\u1EA1i \u0111\u1EC3 g\u1EAFn l\xE0m \u0111\xEDch Element Picker."
    };
  }
  const updated = await syncProjectOrcaTarget(
    settings.webHubDataRoot,
    match.projectId,
    candidateTarget,
    match.capsuleName
  );
  if (!updated.ok) {
    return {
      ok: false,
      projectId: match.projectId,
      message: updated.error
    };
  }
  return {
    ok: true,
    projectId: match.projectId,
    target: updated.target ?? candidateTarget,
    syncMode: updated.syncMode,
    message: updated.message
  };
}
async function activate(orca) {
  clearRuntimeState();
  activeOrca = orca;
  await refreshSettings(orca);
  void updateStatusBar(orca);
  disposables.push(
    orca.settings.onDidChange(() => {
      void refreshSettings(orca).then(async () => {
        await updateStatusBar(orca);
        const snapshot = await buildStateSnapshot(orca, { refreshTabs: false });
        broadcastState(orca, snapshot);
      });
    })
  );
  disposables.push(
    orca.events.on("workspace.changed", () => {
      workspaceCache = null;
      void updateStatusBar(orca);
      void buildStateSnapshot(orca, { refreshTabs: false }).then((snapshot) => {
        broadcastState(orca, snapshot);
      });
    })
  );
  disposables.push(
    orca.events.on("agent.status.changed", (event) => {
      clearUnlockedForAgentEvent(event);
      void buildStateSnapshot(orca, { refreshTabs: false }).then((snapshot) => {
        broadcastState(orca, snapshot);
      });
    })
  );
  disposables.push(
    orca.hooks.on("agent.launch.before", async (event, next) => {
      try {
        const settings = await ensureSettings(orca);
        if (!settings.autoInjectEnv) return void 0;
        const hasWorkspaceList = orca.host.has("workspace.list");
        if (hasWorkspaceList) {
          if (!event.workspaceId) return void 0;
          const wsEntry = await lookupWorkspaceEntry(orca, event.workspaceId);
          if (!wsEntry || !isLocalWorkspaceRecord(wsEntry)) return void 0;
          const nextEnv2 = planAgentLaunchEnv(event, {
            autoInjectEnv: settings.autoInjectEnv,
            webHubDataRoot: settings.webHubDataRoot,
            workspacePath: wsEntry.path,
            isLocalWorkspace: true
          });
          if (!nextEnv2) return void 0;
          return next({ ...event, env: nextEnv2 });
        }
        const nextEnv = planAgentLaunchEnv(event, {
          autoInjectEnv: settings.autoInjectEnv,
          webHubDataRoot: settings.webHubDataRoot,
          workspacePath: null,
          isLocalWorkspace: true
        });
        return nextEnv ? next({ ...event, env: nextEnv }) : void 0;
      } catch (err) {
        orca.log(`agent.launch.before pass-through error: ${err instanceof Error ? err.message : String(err)}`);
        return void 0;
      }
    })
  );
  disposables.push(
    orca.hooks.on("agent.tool.before", (event) => {
      try {
        if (!isClaudeCodeAgent(event.agent)) return void 0;
        if (!settingsCache.enforceDefaultBrowser) return void 0;
        const key = scopeKeyOf(event);
        if (isSessionUnlocked(key)) return void 0;
        const alive = isBridgeAlive(settingsCache.webHubDataRoot);
        const decision = evaluateToolBefore(event, {
          enforceDefaultBrowser: settingsCache.enforceDefaultBrowser,
          bridgeAlive: alive,
          isSessionUnlocked: false
        });
        if (decision?.deny) {
          orca.log(`Blocked tool '${event.tool}' (${key}): ${decision.deny}`);
          safeNotify(
            orca,
            "AntiFan Web Hub \u0111ang l\xE0 tr\xECnh duy\u1EC7t m\u1EB7c \u0111\u1ECBnh",
            `\u0110\xE3 ch\u1EB7n '${event.tool}' \u2014 vui l\xF2ng d\xF9ng AntiFan MCP.`
          );
          return decision;
        }
        return void 0;
      } catch (err) {
        orca.log(`agent.tool.before pass-through error: ${err instanceof Error ? err.message : String(err)}`);
        return void 0;
      }
    })
  );
  disposables.push(
    orca.hooks.on("agent.tool.after", (event) => {
      try {
        const code = detectAntiFanFallbackUnlock(event);
        if (!code) return;
        const key = scopeKeyOf(event);
        markSessionUnlocked(key, { code, at: Date.now(), tool: event.tool });
        orca.log(`Unlocked fallback for session '${key}' after '${event.tool}' returned ${code}`);
        void buildStateSnapshot(orca, { refreshTabs: false }).then((snapshot) => {
          broadcastState(orca, snapshot);
        });
      } catch (err) {
        orca.log(`agent.tool.after error: ${err instanceof Error ? err.message : String(err)}`);
      }
    })
  );
  disposables.push(
    orca.commands.register("antifan-hub.openPanel", async () => {
      const snapshot = await buildStateSnapshot(orca, { refreshTabs: true });
      await updateStatusBar(orca);
      broadcastState(orca, snapshot);
      const statusText = snapshot.bridge.alive ? `Bridge Online (${snapshot.bridge.host}:${snapshot.bridge.port}, ${snapshot.bridge.tabCount} tab)` : 'Bridge Offline (ch\u1EA1y l\u1EC7nh "Kh\u1EDFi ch\u1EA1y Web Hub (--no-terminal)" ho\u1EB7c m\u1EDF trong b\u1EA3ng \u0111i\u1EC1u khi\u1EC3n AntiFan Web Hub)';
      return `AntiFan Web Hub \u2014 ${statusText}. M\u1EDF tab "AntiFan Web Hub" \u1EDF thanh b\xEAn ph\u1EA3i Orca \u0111\u1EC3 \u0111i\u1EC1u khi\u1EC3n chi ti\u1EBFt.`;
    })
  );
  disposables.push(
    orca.commands.register("antifan-hub.launch", async () => {
      const res = await launchWebHub(orca);
      await updateStatusBar(orca);
      const state = await buildStateSnapshot(orca, { refreshTabs: false });
      broadcastState(orca, state);
      safeNotify(orca, "AntiFan Web Hub", res.message);
      return res.message;
    })
  );
  disposables.push(
    orca.commands.register("antifan-hub.togglePicker", async () => {
      try {
        const settings = await ensureSettings(orca);
        bridgeClient.setDataRoot(settings.webHubDataRoot);
        const res = await bridgeClient.toggleInspect();
        const msg = res.inspecting ? "\u0110\xE3 B\u1EACT Element Picker tr\xEAn AntiFan Web Hub." : "\u0110\xE3 T\u1EAET Element Picker tr\xEAn AntiFan Web Hub.";
        safeNotify(orca, "Element Picker", msg);
        const state = await buildStateSnapshot(orca, { refreshTabs: true });
        state.bridge.inspecting = res.inspecting;
        broadcastState(orca, state);
        return msg;
      } catch (err) {
        const msg = redactBridgeSecrets(err instanceof Error ? err.message : String(err));
        safeNotify(orca, "Element Picker", msg);
        return `Kh\xF4ng th\u1EC3 b\u1EADt/t\u1EAFt Element Picker: ${msg}`;
      }
    })
  );
  disposables.push(
    orca.commands.register("antifan-hub.bindActiveAgent", async () => {
      const res = await bindActiveWorkspaceAgent(orca);
      await updateStatusBar(orca);
      const state = await buildStateSnapshot(orca, { refreshTabs: false });
      broadcastState(orca, state);
      safeNotify(orca, "Element Picker Target", res.message);
      return res.message;
    })
  );
  disposables.push(
    orca.panels.handle("webhub.getState", async (input) => {
      const refreshTabs = input?.refreshTabs !== false;
      const state = await buildStateSnapshot(orca, { refreshTabs });
      await updateStatusBar(orca);
      return state;
    })
  );
  disposables.push(
    orca.panels.handle("webhub.openUrl", async (input) => {
      try {
        const settings = await ensureSettings(orca);
        bridgeClient.setDataRoot(settings.webHubDataRoot);
        const res = await bridgeClient.openUrl(input?.url ?? "", { activate: input?.activate ?? true });
        await recordRecentUrl(orca, res.url);
        const state = await buildStateSnapshot(orca, { refreshTabs: true });
        await updateStatusBar(orca);
        broadcastState(orca, state);
        return { ok: true, url: res.url, tabId: res.tabId, state };
      } catch (err) {
        const error = redactBridgeSecrets(err instanceof Error ? err.message : String(err));
        const state = await buildStateSnapshot(orca, { refreshTabs: false });
        return { ok: false, error, state };
      }
    })
  );
  disposables.push(
    orca.panels.handle("webhub.launch", async (input) => {
      const res = await launchWebHub(orca, Boolean(input?.force));
      await updateStatusBar(orca);
      const state = await buildStateSnapshot(orca, { refreshTabs: false });
      broadcastState(orca, state);
      return { ...res, state };
    })
  );
  disposables.push(
    orca.panels.handle("webhub.switchTab", async (input) => {
      const tabId = typeof input?.tabId === "string" ? input.tabId.trim() : "";
      try {
        const settings = await ensureSettings(orca);
        bridgeClient.setDataRoot(settings.webHubDataRoot);
        const res = await bridgeClient.switchTab(tabId);
        const state = await buildStateSnapshot(orca, { refreshTabs: true });
        await updateStatusBar(orca);
        broadcastState(orca, state);
        return { ok: res.ok, tabId: res.tabId, state };
      } catch (err) {
        const error = redactBridgeSecrets(err instanceof Error ? err.message : String(err));
        const state = await buildStateSnapshot(orca, { refreshTabs: false });
        return { ok: false, tabId, error, state };
      }
    })
  );
  disposables.push(
    orca.panels.handle("webhub.reloadTab", async (input) => {
      try {
        const settings = await ensureSettings(orca);
        bridgeClient.setDataRoot(settings.webHubDataRoot);
        const res = await bridgeClient.reloadTab(input?.tabId);
        const state = await buildStateSnapshot(orca, { refreshTabs: true });
        broadcastState(orca, state);
        return { ok: res.ok, tabId: res.tabId, state };
      } catch (err) {
        const error = redactBridgeSecrets(err instanceof Error ? err.message : String(err));
        const state = await buildStateSnapshot(orca, { refreshTabs: false });
        return { ok: false, tabId: input?.tabId ?? null, error, state };
      }
    })
  );
  disposables.push(
    orca.panels.handle("webhub.togglePicker", async () => {
      try {
        const settings = await ensureSettings(orca);
        bridgeClient.setDataRoot(settings.webHubDataRoot);
        const res = await bridgeClient.toggleInspect();
        const state = await buildStateSnapshot(orca, { refreshTabs: true });
        state.bridge.inspecting = res.inspecting;
        broadcastState(orca, state);
        return { ok: true, inspecting: res.inspecting, state };
      } catch (err) {
        const error = redactBridgeSecrets(err instanceof Error ? err.message : String(err));
        const state = await buildStateSnapshot(orca, { refreshTabs: false });
        return { ok: false, error, state };
      }
    })
  );
  disposables.push(
    orca.panels.handle("webhub.bindOrcaTarget", async (input) => {
      const settings = await ensureSettings(orca);
      const projectId = typeof input?.projectId === "string" ? input.projectId.trim() : "";
      const target = typeof input?.target === "string" ? input.target.trim() : "";
      const updated = await syncProjectOrcaTarget(settings.webHubDataRoot, projectId, target);
      await updateStatusBar(orca);
      const state = await buildStateSnapshot(orca, { refreshTabs: false });
      broadcastState(orca, state);
      if (!updated.ok) {
        return { ok: false, projectId, error: updated.error, message: updated.message, state };
      }
      return {
        ok: true,
        projectId,
        target: updated.target ?? target,
        syncMode: updated.syncMode,
        message: updated.message,
        state
      };
    })
  );
  disposables.push(
    orca.panels.handle("webhub.clearOrcaTarget", async (input) => {
      const settings = await ensureSettings(orca);
      const projectId = typeof input?.projectId === "string" ? input.projectId.trim() : "";
      const cleared = await syncProjectOrcaTarget(settings.webHubDataRoot, projectId, null);
      await updateStatusBar(orca);
      const state = await buildStateSnapshot(orca, { refreshTabs: false });
      broadcastState(orca, state);
      if (!cleared.ok) {
        return { ok: false, projectId, error: cleared.error, message: cleared.message, state };
      }
      return {
        ok: true,
        projectId,
        syncMode: cleared.syncMode,
        message: cleared.message,
        state
      };
    })
  );
  statusTimer = setInterval(() => {
    if (!activeOrca) return;
    void updateStatusBar(activeOrca);
  }, STATUS_POLL_INTERVAL_MS);
  statusTimer.unref?.();
}
function deactivate() {
  clearRuntimeState();
}
export {
  BridgeClient,
  BridgeRpcError,
  FALLBACK_ERROR_CODES,
  ORCA_TARGET_PATTERN,
  PROJECT_PREFERENCES_FILE,
  REFUSED_ORCA_BROWSER_ANTIFAN_FIRST,
  REFUSED_PLAYWRIGHT_ANTIFAN_FIRST,
  WORKSPACE_CAPSULES_FILE,
  clearProjectOrcaTarget,
  deactivate,
  activate as default,
  detectAntiFanFallbackUnlock,
  detectOrcaBrowserCommand,
  discoverBridgeCandidates,
  evaluateToolBefore,
  getProjectOrcaTarget,
  isBridgeAlive,
  isClaudeCodeAgent,
  isPidAlive,
  isValidOrcaTarget,
  isValidProjectId,
  isWslWorkspacePath,
  pickLiveBridgeCandidate,
  planAgentLaunchEnv,
  readProjectPreferencesDocument,
  readWorkspaceCapsules,
  redactBridgeSecrets,
  resolveAgentOrcaTarget,
  resolveAntiFanProjectForWorkspace,
  resolveWebHubLaunchCommand,
  scopeKeyOf,
  setLaunchSpawnerForTest,
  setProjectAppearanceSyncForTest,
  setProjectOrcaTarget,
  validateWebHubUrl,
  writeJsonAtomic
};
