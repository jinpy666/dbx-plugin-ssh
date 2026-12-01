//#region \0rolldown/runtime.js
var __commonJSMin = (cb, mod) => () => (mod || (cb((mod = { exports: {} }).exports, mod), cb = null), mod.exports);
//#endregion
//#region vendor/fig-npm/autocomplete-generators/lib/src/resolve.js
var require_resolve = /* @__PURE__ */ __commonJSMin(((exports) => {
	Object.defineProperty(exports, "__esModule", { value: true });
	exports.shellExpand = exports.ensureTrailingSlash = void 0;
	var ensureTrailingSlash = (str) => str.endsWith("/") ? str : `${str}/`;
	exports.ensureTrailingSlash = ensureTrailingSlash;
	var replaceTilde = (path, homeDir) => {
		if (path.startsWith("~") && (path.length === 1 || path.charAt(1) === "/")) return path.replace("~", homeDir);
		return path;
	};
	var replaceVariables = (path, environmentVariables) => {
		return path.replace(/\$([A-Za-z0-9_]+)/g, (key) => {
			var _a;
			return (_a = environmentVariables[key.slice(1)]) !== null && _a !== void 0 ? _a : key;
		}).replace(/\$\{([A-Za-z0-9_]+)(?::-([^}]+))?\}/g, (match, envKey, defaultValue) => {
			var _a, _b;
			return (_b = (_a = environmentVariables[envKey]) !== null && _a !== void 0 ? _a : defaultValue) !== null && _b !== void 0 ? _b : match;
		});
	};
	var shellExpand = (path, context) => {
		var _a;
		const { environmentVariables } = context;
		return replaceVariables(replaceTilde(path, (_a = environmentVariables === null || environmentVariables === void 0 ? void 0 : environmentVariables.HOME) !== null && _a !== void 0 ? _a : "~"), environmentVariables);
	};
	exports.shellExpand = shellExpand;
}));
//#endregion
//#region vendor/fig-npm/autocomplete-generators/lib/src/filepaths.js
var require_filepaths = /* @__PURE__ */ __commonJSMin(((exports) => {
	var __awaiter = exports && exports.__awaiter || function(thisArg, _arguments, P, generator) {
		function adopt(value) {
			return value instanceof P ? value : new P(function(resolve) {
				resolve(value);
			});
		}
		return new (P || (P = Promise))(function(resolve, reject) {
			function fulfilled(value) {
				try {
					step(generator.next(value));
				} catch (e) {
					reject(e);
				}
			}
			function rejected(value) {
				try {
					step(generator["throw"](value));
				} catch (e) {
					reject(e);
				}
			}
			function step(result) {
				result.done ? resolve(result.value) : adopt(result.value).then(fulfilled, rejected);
			}
			step((generator = generator.apply(thisArg, _arguments || [])).next());
		});
	};
	Object.defineProperty(exports, "__esModule", { value: true });
	exports.filepaths = exports.folders = exports.getCurrentInsertedDirectory = exports.sortFilesAlphabetically = void 0;
	var resolve_1 = require_resolve();
	function sortFilesAlphabetically(array, skip = []) {
		const skipLower = skip.map((str) => str.toLowerCase());
		const results = array.filter((x) => !skipLower.includes(x.toLowerCase()));
		return [
			...results.filter((x) => !x.startsWith(".")).sort((a, b) => a.localeCompare(b)),
			...results.filter((x) => x.startsWith(".")).sort((a, b) => a.localeCompare(b)),
			"../"
		];
	}
	exports.sortFilesAlphabetically = sortFilesAlphabetically;
	/**
	* @param cwd - The current working directory when the user started typing the new path
	* @param searchTerm - The path inserted by the user, it can be relative to cwd or absolute
	* @returns The directory the user inserted, taking into account the cwd.
	*/
	var getCurrentInsertedDirectory = (cwd, searchTerm, context) => {
		if (cwd === null) return "/";
		const resolvedPath = (0, resolve_1.shellExpand)(searchTerm, context);
		const dirname = resolvedPath.slice(0, resolvedPath.lastIndexOf("/") + 1);
		if (dirname === "") return (0, resolve_1.ensureTrailingSlash)(cwd);
		return dirname.startsWith("/") ? dirname : `${(0, resolve_1.ensureTrailingSlash)(cwd)}${dirname}`;
	};
	exports.getCurrentInsertedDirectory = getCurrentInsertedDirectory;
	/**
	* Sugar over using the `filepaths` template with `filterTemplateSuggestions`. If any of the
	* conditions match, the suggestion will be accepted.
	*
	* Basic filepath filters can be replaced with this generator.
	*
	* @example
	* ```
	* // inside a `Fig.Arg`...
	* generators: filepaths({ extensions: ["mjs", "js", "json"] });
	* ```
	*/
	function filepathsFn(options = {}) {
		const { extensions = [], equals = [], matches, filterFolders = false, editFileSuggestions, editFolderSuggestions, rootDirectory, showFolders = "always" } = options;
		const extensionsSet = new Set(extensions);
		const equalsSet = new Set(equals);
		const shouldFilterSuggestions = () => extensions.length > 0 || equals.length > 0 || matches;
		const filterSuggestions = (suggestions = []) => {
			if (!shouldFilterSuggestions()) return suggestions;
			return suggestions.filter(({ name = "", type }) => {
				if (!filterFolders && type === "folder") return true;
				if (equalsSet.has(name)) return true;
				if (matches && !!name.match(matches)) return true;
				const [, ...suggestionExtensions] = name.split(".");
				if (suggestionExtensions.length >= 1) {
					let i = suggestionExtensions.length - 1;
					let stackedExtensions = suggestionExtensions[i];
					do {
						if (extensionsSet.has(stackedExtensions)) return true;
						i -= 1;
						stackedExtensions = [suggestionExtensions[i], stackedExtensions].join(".");
					} while (i >= 0);
				}
				return false;
			});
		};
		const postProcessSuggestions = (suggestions = []) => {
			if (!editFileSuggestions && !editFolderSuggestions) return suggestions;
			return suggestions.map((suggestion) => Object.assign(Object.assign({}, suggestion), (suggestion.type === "file" ? editFileSuggestions : editFolderSuggestions) || {}));
		};
		return {
			trigger: (oldToken, newToken) => {
				const oldLastSlashIndex = oldToken.lastIndexOf("/");
				const newLastSlashIndex = newToken.lastIndexOf("/");
				if (oldLastSlashIndex !== newLastSlashIndex) return true;
				if (oldLastSlashIndex === -1 && newLastSlashIndex === -1) return false;
				return oldToken.slice(0, oldLastSlashIndex) !== newToken.slice(0, newLastSlashIndex);
			},
			getQueryTerm: (token) => token.slice(token.lastIndexOf("/") + 1),
			custom: (_, executeCommand, generatorContext) => __awaiter(this, void 0, void 0, function* () {
				var _a;
				const { isDangerous, currentWorkingDirectory, searchTerm } = generatorContext;
				const currentInsertedDirectory = (_a = (0, exports.getCurrentInsertedDirectory)(rootDirectory !== null && rootDirectory !== void 0 ? rootDirectory : currentWorkingDirectory, searchTerm, generatorContext)) !== null && _a !== void 0 ? _a : "/";
				try {
					const sortedFiles = sortFilesAlphabetically((yield executeCommand({
						command: "ls",
						args: ["-1ApL"],
						cwd: currentInsertedDirectory
					})).stdout.split("\n"), [".DS_Store"]);
					const generatorOutputArray = [];
					for (const name of sortedFiles) if (name) {
						const templateType = name.endsWith("/") ? "folders" : "filepaths";
						if (templateType === "filepaths" && showFolders !== "only" || templateType === "folders" && showFolders !== "never") generatorOutputArray.push({
							type: templateType === "filepaths" ? "file" : "folder",
							name,
							insertValue: name,
							isDangerous,
							context: { templateType }
						});
					}
					return postProcessSuggestions(filterSuggestions(generatorOutputArray));
				} catch (err) {
					return [];
				}
			})
		};
	}
	exports.folders = Object.assign(() => filepathsFn({ showFolders: "only" }), Object.freeze(filepathsFn({ showFolders: "only" })));
	exports.filepaths = Object.assign(filepathsFn, Object.freeze(filepathsFn()));
}));
//#endregion
//#region vendor/fig-npm/autocomplete-generators/lib/src/keyvalue.js
var require_keyvalue = /* @__PURE__ */ __commonJSMin(((exports) => {
	var __awaiter = exports && exports.__awaiter || function(thisArg, _arguments, P, generator) {
		function adopt(value) {
			return value instanceof P ? value : new P(function(resolve) {
				resolve(value);
			});
		}
		return new (P || (P = Promise))(function(resolve, reject) {
			function fulfilled(value) {
				try {
					step(generator.next(value));
				} catch (e) {
					reject(e);
				}
			}
			function rejected(value) {
				try {
					step(generator["throw"](value));
				} catch (e) {
					reject(e);
				}
			}
			function step(result) {
				result.done ? resolve(result.value) : adopt(result.value).then(fulfilled, rejected);
			}
			step((generator = generator.apply(thisArg, _arguments || [])).next());
		});
	};
	Object.defineProperty(exports, "__esModule", { value: true });
	exports.keyValueList = exports.keyValue = exports.valueList = void 0;
	/** Cache of Fig suggestions using the string[]/Suggestion[]/function as a key */
	var suggestionCache = /* @__PURE__ */ new Map();
	function appendToInsertValue(append, suggestions) {
		if (append.length === 0) return suggestions;
		return suggestions.map((item) => item.insertValue ? item : Object.assign(Object.assign({}, item), { insertValue: item.name + append }));
	}
	function kvSuggestionsToFigSuggestions(suggestions, append, init) {
		return __awaiter(this, void 0, void 0, function* () {
			if (typeof suggestions === "function") return appendToInsertValue(append, yield suggestions(...init));
			if (typeof suggestions[0] === "string") return appendToInsertValue(append, suggestions.map((name) => ({ name })));
			return appendToInsertValue(append, suggestions);
		});
	}
	function getSuggestions(suggestions, append, useSuggestionCache, init) {
		return __awaiter(this, void 0, void 0, function* () {
			if (useSuggestionCache || Array.isArray(suggestions)) {
				let value = suggestionCache.get(suggestions);
				if (value === void 0) {
					value = yield kvSuggestionsToFigSuggestions(suggestions, append, init);
					suggestionCache.set(suggestions, value);
				}
				return value;
			}
			return kvSuggestionsToFigSuggestions(suggestions, append, init);
		});
	}
	function shouldUseCache(isKey, cache) {
		if (typeof cache === "string") return isKey && cache === "keys" || !isKey && cache === "values";
		return cache;
	}
	/** Get the final index of any of the strings */
	function lastIndexOf(haystack, ...needles) {
		return Math.max(...needles.map((needle) => haystack.lastIndexOf(needle)));
	}
	function removeRepeatSuggestions(alreadyUsed, suggestions) {
		const seen = new Set(alreadyUsed);
		return suggestions.filter((suggestion) => {
			var _a;
			if (typeof suggestion.name === "string") return !seen.has(suggestion.name);
			return !((_a = suggestion.name) === null || _a === void 0 ? void 0 : _a.some((name) => seen.has(name)));
		});
	}
	/**
	* Create a generator that gives suggestions for val,val,... arguments. You
	* can use a `string[]` or `Fig.Suggestion[]` for the values.
	*
	* You can set `cache: true` to enable caching results. The suggestions are cached
	* globally using the function as a key, so enabling caching for any one generator
	* will set the cache values for the functions for the entire spec. This behavior
	* can be used to compose expensive generators without incurring a cost every time
	* they're used.
	*
	* The primary use of this is to enable the same caching behavior as `keyValue`
	* and `keyValueList`. If your goal is to create a $PATH-like value, use a generator
	* object literal: `{ template: "filepaths", trigger: ":", getQueryTerm: ":" }`
	*/
	function valueList({ delimiter = ",", values = [], cache = false, insertDelimiter = false, allowRepeatedValues = false }) {
		return {
			trigger: (newToken, oldToken) => newToken.lastIndexOf(delimiter) !== oldToken.lastIndexOf(delimiter),
			getQueryTerm: (token) => token.slice(token.lastIndexOf(delimiter) + delimiter.length),
			custom: (...init) => __awaiter(this, void 0, void 0, function* () {
				var _a;
				const out = yield getSuggestions(values, insertDelimiter ? delimiter : "", cache, init);
				if (allowRepeatedValues) return out;
				const [tokens] = init;
				return removeRepeatSuggestions((_a = tokens[tokens.length - 1]) === null || _a === void 0 ? void 0 : _a.split(delimiter), out);
			})
		};
	}
	exports.valueList = valueList;
	/**
	* Create a generator that gives suggestions for key=value arguments. You
	* can use a `string[]` or `Fig.Suggestion[]` for the keys and values, or a
	* function with the same signature as `Fig.Generator["custom"]`.
	*
	* You can set `cache: true` to enable caching results. The suggestions are cached
	* globally using the function as a key, so enabling caching for any one generator
	* will set the cache values for the functions for the entire spec. This behavior
	* can be used to copmpose expensive key/value generators without incurring the
	* initial cost every time they're used.
	*
	* Note that you should only cache generators that produce the same output regardless
	* of their input. You can cache either the keys or values individually using `"keys"`
	* or `"values"` as the `cache` property value.
	*
	* @example
	*
	* ```typescript
	* // set-values a=1 b=3 c=2
	* const spec: Fig.Spec = {
	*   name: "set-values",
	*   args: {
	*     name: "values",
	*     isVariadic: true,
	*     generators: keyValue({
	*       keys: ["a", "b", "c"],
	*       values: ["1", "2", "3"],
	*     }),
	*   },
	* }
	* ```
	*
	* @example The separator between keys and values can be customized (default: `=`)
	*
	* ```typescript
	* // key1:value
	* keyValue({
	*   separator: ":",
	*   keys: [
	*     { name: "key1", icon: "fig://icon?type=string" },
	*     { name: "key2", icon: "fig://icon?type=string" },
	*   ],
	* }),
	* ```
	*/
	function keyValue({ separator = "=", keys = [], values = [], cache = false, insertSeparator = true }) {
		return {
			trigger: (newToken, oldToken) => newToken.indexOf(separator) !== oldToken.indexOf(separator),
			getQueryTerm: (token) => token.slice(token.indexOf(separator) + 1),
			custom: (...init) => __awaiter(this, void 0, void 0, function* () {
				const [tokens] = init;
				const isKey = !tokens[tokens.length - 1].includes(separator);
				const suggestions = isKey ? keys : values;
				const useCache = shouldUseCache(isKey, cache);
				return getSuggestions(suggestions, isKey ? insertSeparator ? separator : "" : "", useCache, init);
			})
		};
	}
	exports.keyValue = keyValue;
	/**
	* Create a generator that gives suggestions for `k=v,k=v,...` arguments. You
	* can use a `string[]` or `Fig.Suggestion[]` for the keys and values, or a
	* function with the same signature as `Fig.Generator["custom"]`
	*
	* You can set `cache: true` to enable caching results. The suggestions are cached
	* globally using the function as a key, so enabling caching for any one generator
	* will set the cache values for the functions for the entire spec. This behavior
	* can be used to copmpose expensive key/value generators without incurring the
	* initial cost every time they're used.
	*
	* Note that you should only cache generators that produce the same output regardless
	* of their input. You can cache either the keys or values individually using `"keys"`
	* or `"values"` as the `cache` property value.
	*
	* @example
	*
	* ```typescript
	* // set-values a=1,b=3,c=2
	* const spec: Fig.Spec = {
	*   name: "set-values",
	*   args: {
	*     name: "values",
	*     generators: keyValueList({
	*       keys: ["a", "b", "c"],
	*       values: ["1", "2", "3"],
	*     }),
	*   },
	* }
	* ```
	*
	* @example
	*
	* The separator between keys and values can be customized. It's `=` by
	* default. You can also change the key/value pair delimiter, which is `,`
	* by default.
	*
	* ```typescript
	* // key1:value&key2:another
	* keyValueList({
	*   separator: ":",
	*   delimiter: "&"
	*   keys: [
	*     { name: "key1", icon: "fig://icon?type=string" },
	*     { name: "key2", icon: "fig://icon?type=string" },
	*   ],
	* }),
	* ```
	*/
	function keyValueList({ separator = "=", delimiter = ",", keys = [], values = [], cache = false, insertSeparator = true, insertDelimiter = false, allowRepeatedKeys = false, allowRepeatedValues = true }) {
		return {
			trigger: (newToken, oldToken) => {
				return lastIndexOf(newToken, separator, delimiter) !== lastIndexOf(oldToken, separator, delimiter);
			},
			getQueryTerm: (token) => {
				const index = lastIndexOf(token, separator, delimiter);
				return token.slice(index + 1);
			},
			custom: (...init) => __awaiter(this, void 0, void 0, function* () {
				const [tokens] = init;
				const finalToken = tokens[tokens.length - 1];
				const index = lastIndexOf(finalToken, separator, delimiter);
				const isKey = index === -1 || finalToken.slice(index, index + separator.length) !== separator;
				const suggestions = isKey ? keys : values;
				const useCache = shouldUseCache(isKey, cache);
				const out = yield getSuggestions(suggestions, isKey ? insertSeparator ? separator : "" : insertDelimiter ? delimiter : "", useCache, init);
				if (isKey) {
					if (allowRepeatedKeys) return out;
					return removeRepeatSuggestions(finalToken.split(delimiter).map((chunk) => chunk.slice(0, chunk.indexOf(separator))), out);
				}
				if (allowRepeatedValues) return out;
				return removeRepeatSuggestions(finalToken.split(delimiter).map((chunk) => chunk.slice(chunk.indexOf(separator) + separator.length)), out);
			})
		};
	}
	exports.keyValueList = keyValueList;
}));
//#endregion
//#region vendor/fig-npm/autocomplete-generators/lib/src/ai.js
var require_ai = /* @__PURE__ */ __commonJSMin(((exports) => {
	var __awaiter = exports && exports.__awaiter || function(thisArg, _arguments, P, generator) {
		function adopt(value) {
			return value instanceof P ? value : new P(function(resolve) {
				resolve(value);
			});
		}
		return new (P || (P = Promise))(function(resolve, reject) {
			function fulfilled(value) {
				try {
					step(generator.next(value));
				} catch (e) {
					reject(e);
				}
			}
			function rejected(value) {
				try {
					step(generator["throw"](value));
				} catch (e) {
					reject(e);
				}
			}
			function step(result) {
				result.done ? resolve(result.value) : adopt(result.value).then(fulfilled, rejected);
			}
			step((generator = generator.apply(thisArg, _arguments || [])).next());
		});
	};
	Object.defineProperty(exports, "__esModule", { value: true });
	exports.ai = void 0;
	var MAX_CHARS = 16388 * .8;
	/**
	* A generator that uses the Fig AI API to generate suggestions.
	*
	* @param prompt The prompt to use for the AI. Can be a string or a generator function.
	* @param message The message to send to the AI. Can be a string or a generator function.
	* @param postProcess A function to post-process the AI's response.
	* @param temperature The temperature to use for the AI.
	* @returns A Fig generator.
	*/
	function ai({ name, prompt, message, postProcess, temperature, splitOn }) {
		return {
			scriptTimeout: 15e3,
			custom: (tokens, executeCommand, generatorContext) => __awaiter(this, void 0, void 0, function* () {
				var _a, _b;
				const settingOutput = yield executeCommand({
					command: "fig",
					args: [
						"settings",
						"--format",
						"json",
						"autocomplete.ai.enabled"
					]
				});
				if (!JSON.parse(settingOutput.stdout)) return [];
				const promptString = typeof prompt === "function" ? yield prompt({
					tokens,
					executeCommand,
					generatorContext
				}) : prompt;
				const messageString = typeof message === "function" ? yield message({
					tokens,
					executeCommand,
					generatorContext
				}) : message;
				if (messageString === null || messageString.length === 0) {
					console.warn("No message provided to AI generator");
					return [];
				}
				const budget = MAX_CHARS - ((_a = promptString === null || promptString === void 0 ? void 0 : promptString.length) !== null && _a !== void 0 ? _a : 0);
				const body = {
					model: "gpt-3.5-turbo",
					source: "autocomplete",
					name,
					messages: [...promptString ? [{
						role: "system",
						content: promptString
					}] : [], {
						role: "user",
						content: messageString.slice(0, budget)
					}],
					temperature
				};
				const requestOutput = yield executeCommand({
					command: "fig",
					args: [
						"_",
						"request",
						"--route",
						"/ai/chat",
						"--method",
						"POST",
						"--body",
						JSON.stringify(body)
					]
				});
				const json = JSON.parse(requestOutput.stdout);
				return (_b = json === null || json === void 0 ? void 0 : json.choices.map((c) => {
					var _a;
					return (_a = c === null || c === void 0 ? void 0 : c.message) === null || _a === void 0 ? void 0 : _a.content;
				}).filter((c) => typeof c === "string").flatMap((c) => splitOn ? c.split(splitOn).filter((s) => s.trim().length > 0) : [c]).map((out) => {
					if (postProcess) return postProcess(out);
					const text = out.trim().replace(/\n/g, " ");
					return {
						icon: "🪄",
						name: text,
						insertValue: `'${text}'`,
						description: "Generated by Fig AI"
					};
				})) !== null && _b !== void 0 ? _b : [];
			})
		};
	}
	exports.ai = ai;
}));
//#endregion
//#region fig-autocomplete/src/systemctl.ts
var import_lib = (/* @__PURE__ */ __commonJSMin(((exports) => {
	var __createBinding = exports && exports.__createBinding || (Object.create ? (function(o, m, k, k2) {
		if (k2 === void 0) k2 = k;
		var desc = Object.getOwnPropertyDescriptor(m, k);
		if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) desc = {
			enumerable: true,
			get: function() {
				return m[k];
			}
		};
		Object.defineProperty(o, k2, desc);
	}) : (function(o, m, k, k2) {
		if (k2 === void 0) k2 = k;
		o[k2] = m[k];
	}));
	var __exportStar = exports && exports.__exportStar || function(m, exports$1) {
		for (var p in m) if (p !== "default" && !Object.prototype.hasOwnProperty.call(exports$1, p)) __createBinding(exports$1, m, p);
	};
	Object.defineProperty(exports, "__esModule", { value: true });
	exports.ai = exports.folders = exports.filepaths = void 0;
	var filepaths_1 = require_filepaths();
	Object.defineProperty(exports, "filepaths", {
		enumerable: true,
		get: function() {
			return filepaths_1.filepaths;
		}
	});
	Object.defineProperty(exports, "folders", {
		enumerable: true,
		get: function() {
			return filepaths_1.folders;
		}
	});
	__exportStar(require_keyvalue(), exports);
	var ai_1 = require_ai();
	Object.defineProperty(exports, "ai", {
		enumerable: true,
		get: function() {
			return ai_1.ai;
		}
	});
})))();
var unitGenerator = { custom: async (tokens, executeShellCommand) => {
	const { stdout } = await executeShellCommand({
		command: "systemctl",
		args: [
			"list-units",
			"-o",
			"json",
			"--all",
			"--full",
			...tokens.includes("--user") ? ["--user"] : []
		]
	});
	const suggustions = JSON.parse(stdout).map((unit) => {
		let activeEmoji;
		if (unit.active === "active") activeEmoji = "✅";
		else if (unit.active === "reloading") activeEmoji = "🔄";
		else if (unit.active === "inactive") activeEmoji = "🛑";
		else if (unit.active === "failed") activeEmoji = "❌";
		else if (unit.active === "activating") activeEmoji = "⏳";
		else if (unit.active === "deactivating") activeEmoji = "⏳";
		else activeEmoji = "❓";
		const activeString = unit.active.charAt(0).toUpperCase() + unit.active.slice(1);
		return {
			name: unit.unit,
			description: `${activeString} - ${unit.description}`,
			icon: activeEmoji
		};
	});
	suggustions.sort((a, b) => a.name.localeCompare(b.name, void 0, { usage: "sort" }));
	return suggustions;
} };
var unitFileGenerator = { custom: async (tokens, executeShellCommand) => {
	const { stdout } = await executeShellCommand({
		command: "systemctl",
		args: [
			"list-unit-files",
			"-o",
			"json",
			"--all",
			"--full",
			...tokens.includes("--user") ? ["--user"] : []
		]
	});
	const suggustions = JSON.parse(stdout).map((unit) => {
		let loadedEmoji;
		if (unit.state === "enabled") loadedEmoji = "✅";
		else if (unit.state === "disabled") loadedEmoji = "🛑";
		else loadedEmoji = "❓";
		const loadedString = unit.state?.charAt(0).toUpperCase() + unit.state?.slice(1);
		return {
			name: unit.unit_file,
			description: loadedString,
			icon: loadedEmoji
		};
	});
	suggustions.sort((a, b) => a.name.localeCompare(b.name, void 0, { usage: "sort" }));
	return suggustions;
} };
var completionSpec = {
	name: "systemctl",
	description: "",
	subcommands: [
		{
			name: "list-units",
			description: "List units currently in memory",
			args: {
				name: "PATTERN",
				generators: unitGenerator,
				isVariadic: true,
				isOptional: true
			}
		},
		{
			name: "list-sockets",
			description: "List socket units currently in memory ordered by address",
			args: {
				name: "PATTERN",
				isVariadic: true,
				isOptional: true
			}
		},
		{
			name: "list-timers",
			description: "List timer units currently in memory ordered by next elapse",
			args: {
				name: "PATTERN",
				isVariadic: true,
				isOptional: true
			}
		},
		{
			name: "is-active",
			description: "Check whether units are active",
			args: {
				name: "PATTERN",
				generators: unitGenerator,
				isVariadic: true
			}
		},
		{
			name: "is-failed",
			description: "Check whether units are failed",
			args: {
				name: "PATTERN",
				generators: unitGenerator,
				isVariadic: true
			}
		},
		{
			name: "status",
			description: "Show runtime status of one or more units",
			args: {
				name: "PATTERN or PID",
				generators: unitGenerator,
				isVariadic: true,
				isOptional: true
			}
		},
		{
			name: "show",
			description: "Show properties of one or more",
			args: {
				name: "PATTERN or JOB",
				generators: unitGenerator,
				isVariadic: true,
				isOptional: true
			}
		},
		{
			name: "cat",
			description: "Show files and drop-ins of specified units",
			args: {
				name: "PATTERN",
				generators: unitGenerator,
				isVariadic: true
			}
		},
		{
			name: "help",
			description: "Show manual for one or more units",
			args: {
				name: "PATTERN or PID",
				generators: unitGenerator,
				isVariadic: true
			}
		},
		{
			name: "list-dependencies",
			description: "Recursively show units which are required or wanted by the units or by which those",
			args: {
				name: "PATTERN",
				generators: unitGenerator,
				isVariadic: true,
				isOptional: true
			}
		},
		{
			name: "start",
			description: "Start (activate) one or more units",
			args: {
				name: "UNIT",
				generators: unitGenerator,
				isVariadic: true
			}
		},
		{
			name: "stop",
			description: "Stop (deactivate) one or more units",
			args: {
				name: "UNIT",
				generators: unitGenerator,
				isVariadic: true
			}
		},
		{
			name: "reload",
			description: "Reload one or more units",
			args: {
				name: "UNIT",
				generators: unitGenerator,
				isVariadic: true
			}
		},
		{
			name: "restart",
			description: "Start or restart one or more units",
			args: {
				name: "UNIT",
				generators: unitGenerator,
				isVariadic: true
			}
		},
		{
			name: "try-restart",
			description: "Restart one or more units if active",
			args: {
				name: "UNIT",
				generators: unitGenerator,
				isVariadic: true
			}
		},
		{
			name: "reload-or-restart",
			description: "Reload one or more units if possible, otherwise start or restart",
			args: {
				name: "UNIT",
				isVariadic: true
			}
		},
		{
			name: "try-reload-or-restart",
			description: "If active, reload one or more units, if supported, otherwise restart",
			args: {
				name: "UNIT",
				generators: unitGenerator,
				isVariadic: true
			}
		},
		{
			name: "isolate",
			description: "Start one unit and stop all others",
			args: {
				name: "UNIT",
				generators: unitGenerator
			}
		},
		{
			name: "kill",
			description: "Send signal to processes of a unit",
			args: {
				name: "UNIT",
				generators: unitGenerator,
				isVariadic: true
			}
		},
		{
			name: "clean",
			description: "Clean runtime, cache, state, logs or configuration of unit",
			args: {
				name: "UNIT",
				generators: unitGenerator,
				isVariadic: true
			}
		},
		{
			name: "freeze",
			description: "Freeze execution of unit processes",
			args: {
				name: "PATTERN",
				isVariadic: true
			}
		},
		{
			name: "thaw",
			description: "Resume execution of a frozen unit",
			args: {
				name: "PATTERN",
				isVariadic: true
			}
		},
		{
			name: "set-property",
			description: "Sets one or more properties of a unit",
			args: [{
				name: "UNIT",
				generators: unitGenerator
			}, { name: "PROPERTY=VALUE" }]
		},
		{
			name: "bind",
			description: "Bind-mount a path from the host into a unit's namespace",
			args: [
				{
					name: "UNIT",
					generators: unitGenerator
				},
				{
					name: "PATH",
					template: "filepaths"
				},
				{
					name: "PATH",
					template: "filepaths",
					isOptional: true
				}
			]
		},
		{
			name: "mount-image",
			description: "Mount an image from the host into a unit's namespace",
			args: [
				{
					name: "UNIT",
					generators: unitGenerator
				},
				{
					name: "PATH",
					template: "filepaths"
				},
				{
					name: "PATH",
					template: "filepaths",
					isOptional: true
				},
				{
					name: "OPTS",
					isOptional: true
				}
			]
		},
		{
			name: "service-log-level",
			description: "Get/set logging threshold for service",
			args: [{ name: "SERVICE" }, {
				name: "LEVEL",
				isOptional: true
			}]
		},
		{
			name: "service-log-target",
			description: "Get/set logging target for service",
			args: [{ name: "SERVICE" }, {
				name: "TARGET",
				isOptional: true
			}]
		},
		{
			name: "reset-failed",
			description: "Reset failed state for all, one, or more units",
			args: {
				name: "PATTERN",
				isVariadic: true,
				isOptional: true
			}
		},
		{
			name: "list-unit-files",
			description: "List installed unit files",
			args: {
				name: "PATTERN",
				generators: unitFileGenerator,
				isVariadic: true,
				isOptional: true
			}
		},
		{
			name: "enable",
			description: "Enable one or more unit files",
			args: {
				name: "UNIT|PATH",
				generators: [unitFileGenerator, (0, import_lib.filepaths)({ extensions: ["service"] })],
				isVariadic: true,
				isOptional: true
			}
		},
		{
			name: "disable",
			description: "Disable one or more unit files",
			args: {
				name: "UNIT|PATH",
				generators: [unitGenerator, (0, import_lib.filepaths)({ extensions: ["service"] })],
				isVariadic: true
			}
		},
		{
			name: "reenable",
			description: "Reenable one or more unit files",
			args: {
				name: "UNIT",
				generators: unitFileGenerator,
				isVariadic: true
			}
		},
		{
			name: "preset",
			description: "Enable/disable one or more unit files based on preset configuration",
			args: {
				name: "UNIT",
				generators: unitFileGenerator,
				isVariadic: true
			}
		},
		{
			name: "preset-all",
			description: "Enable/disable all unit files based on preset configuration",
			args: {
				name: "UNIT",
				generators: unitFileGenerator,
				isVariadic: true
			}
		},
		{
			name: "mask",
			description: "Mask one or more unit files",
			args: {
				name: "UNIT",
				generators: unitFileGenerator,
				isVariadic: true
			}
		},
		{
			name: "unmask",
			description: "Unmask one or more unit files",
			args: {
				name: "UNIT",
				generators: unitFileGenerator,
				isVariadic: true
			}
		},
		{
			name: "link",
			description: "Link one or more units files into the search path",
			args: {
				name: "PATH",
				template: "filepaths",
				isVariadic: true
			}
		},
		{
			name: "revert",
			description: "Revert one or more unit files to vendor version",
			args: {
				name: "UNIT",
				generators: unitFileGenerator,
				isVariadic: true
			}
		},
		{
			name: "add-wants",
			description: "Add 'Wants' dependency for the target on specified one or more units",
			args: [{ name: "TARGET" }, {
				name: "UNIT",
				isVariadic: true
			}]
		},
		{
			name: "add-requires",
			description: "Add 'Requires' dependency for the target on specified one or more units",
			args: [{ name: "TARGET" }, {
				name: "UNIT",
				isVariadic: true
			}]
		},
		{
			name: "edit",
			description: "Edit one or more unit files",
			args: {
				name: "UNIT",
				generators: unitGenerator,
				isVariadic: true
			}
		},
		{
			name: "get-default",
			description: "Get the name of the default target"
		},
		{
			name: "set-default",
			description: "Set the default target",
			args: { name: "TARGET" }
		},
		{
			name: "list-jobs",
			description: "List jobs",
			args: {
				name: "PATTERN",
				isVariadic: true,
				isOptional: true
			}
		},
		{
			name: "cancel",
			description: "Cancel all, one, or more jobs",
			args: {
				name: "JOB",
				isVariadic: true,
				isOptional: true
			}
		},
		{
			name: "show-environment",
			description: "Dump environment"
		},
		{
			name: "set-environment",
			description: "Set one or more environment variables",
			args: {
				name: "VARIABLE=VALUE",
				isVariadic: true
			}
		},
		{
			name: "unset-environment",
			description: "Unset one or more environment variables",
			args: {
				name: "VARIABLE",
				isVariadic: true
			}
		},
		{
			name: "import-environment",
			description: "Import all or some environment variables",
			args: {
				name: "VARIABLE",
				isVariadic: true
			}
		},
		{
			name: "daemon-reload",
			description: "Reload systemd manager configuration"
		},
		{
			name: "daemon-reexec",
			description: "Reexecute systemd manager"
		},
		{
			name: "log-level",
			description: "Get/set logging threshold for manager",
			args: {
				name: "LEVEL",
				isOptional: true
			}
		},
		{
			name: "log-target",
			description: "Get/set logging target for manager",
			args: {
				name: "TARGET",
				isOptional: true
			}
		},
		{
			name: "service-watchdogs",
			description: "Get/set service watchdog state",
			args: {
				name: "BOOL",
				isOptional: true,
				suggestions: ["true", "false"]
			}
		},
		{
			name: "is-system-running",
			description: "Check whether system is fully running"
		},
		{
			name: "default",
			description: "Enter system default mode",
			isDangerous: true
		},
		{
			name: "rescue",
			description: "Enter system rescue mode",
			isDangerous: true
		},
		{
			name: "emergency",
			description: "Enter system emergency mode",
			isDangerous: true
		},
		{
			name: "halt",
			description: "Shut down and halt the system",
			isDangerous: true
		},
		{
			name: "poweroff",
			description: "Shut down and power-off the system",
			isDangerous: true
		},
		{
			name: "reboot",
			description: "Shut down and reboot the system",
			isDangerous: true
		},
		{
			name: "kexec",
			description: "Shut down and reboot the system with kexec",
			isDangerous: true
		},
		{
			name: "exit",
			description: "Request user instance or container exit",
			args: {
				name: "EXIT_CODE",
				isOptional: true
			},
			isDangerous: true
		},
		{
			name: "switch-root",
			description: "Change to a different root file system",
			args: [{ name: "ROOT" }, { name: "INIT" }],
			isDangerous: true
		},
		{
			name: "suspend",
			description: "Suspend the system",
			isDangerous: true
		},
		{
			name: "hibernate",
			description: "Hibernate the system",
			isDangerous: true
		},
		{
			name: "hybrid-sleep",
			description: "Hibernate and suspend the system",
			isDangerous: true
		},
		{
			name: "suspend-then-hibernate",
			description: "Suspend the system, wake after a period of time, and hibernate",
			isDangerous: true
		}
	],
	options: [
		{
			name: ["-h", "--help"],
			description: "Show this help"
		},
		{
			name: "--version",
			description: "Show package version"
		},
		{
			name: "--system",
			description: "Connect to system manager"
		},
		{
			name: "--user",
			description: "Connect to user service manager"
		},
		{
			name: ["-H", "--host"],
			description: "Operate on remote host",
			args: { name: "[USER@]HOST" }
		},
		{
			name: ["-M", "--machine"],
			description: "Operate on a local container",
			args: { name: "CONTAINER" }
		},
		{
			name: ["-t", "--type"],
			description: "List units of a particular type",
			args: { name: "TYPE" }
		},
		{
			name: "--state",
			description: "List units with particular LOAD or SUB or ACTIVE state",
			exclusiveOn: ["--failed"],
			args: { name: "STATE" }
		},
		{
			name: "--failed",
			description: "Shortcut for --state=failed",
			exclusiveOn: ["--state"]
		},
		{
			name: ["-p", "--property"],
			description: "Show only properties by this name",
			exclusiveOn: ["-P"],
			args: { name: "NAME" }
		},
		{
			name: "-P",
			description: "Equivalent to --value --property=NAME",
			exclusiveOn: [
				"-p",
				"--property",
				"--value"
			]
		},
		{
			name: ["-a", "--all"],
			description: "Show all properties/all units currently in memory, including dead/empty ones. To list all units installed on the system, use 'list-unit-files' instead"
		},
		{
			name: ["-l", "--full"],
			description: "Don't ellipsize unit names on output"
		},
		{
			name: ["-r", "--recursive"],
			description: "Show unit list of host and local containers"
		},
		{
			name: "--reverse",
			description: "Show reverse dependencies with 'list-dependencies'"
		},
		{
			name: "--with-dependencies",
			description: "Show unit dependencies with 'status', 'cat', 'list-units', and 'list-unit-files'"
		},
		{
			name: "--job-mode",
			description: "Specify how to deal with already queued jobs, when queueing a new job",
			args: { name: "MODE" }
		},
		{
			name: ["-T", "--show-transaction"],
			description: "When enqueuing a unit job, show full transaction"
		},
		{
			name: "--show-types",
			description: "When showing sockets, explicitly show their type"
		},
		{
			name: "--value",
			description: "When showing properties, only print the value",
			exclusiveOn: ["-P"]
		},
		{
			name: "--check-inhibitors",
			description: "Specify if checking inhibitors before shutting down sleeping or hibernating",
			exclusiveOn: ["-i"],
			args: { name: "MODE" }
		},
		{
			name: "-i",
			description: "Shortcut for --check-inhibitors=no",
			exclusiveOn: ["--check-inhibitors"]
		},
		{
			name: "--kill-who",
			description: "Whom to send signal to",
			args: { name: "WHO" }
		},
		{
			name: ["-s", "--signal"],
			description: "Which signal to send",
			args: { name: "SIGNAL" }
		},
		{
			name: "--what",
			description: "Which types of resources to remove",
			args: { name: "RESOURCES" }
		},
		{
			name: "--now",
			description: "Start or stop unit after enabling or disabling it"
		},
		{
			name: "--dry-run",
			description: "Only print what would be done"
		},
		{
			name: ["-q", "--quiet"],
			description: "Supress output"
		},
		{
			name: "--wait",
			description: "For (re)start, wait until service stopped again. For is-system-running, wait until startup is completed"
		},
		{
			name: "--no-block",
			description: "Do not wait until operation finished"
		},
		{
			name: "--no-wall",
			description: "Don't send wall message before halt/power-off/reboot"
		},
		{
			name: "--no-reload",
			description: "Don't reload daemon after en-/dis-abling unit files"
		},
		{
			name: "--legend",
			description: "Enable/disable the legend (column headers and hints)",
			args: {
				name: "BOOL",
				suggestions: ["true", "false"]
			}
		},
		{
			name: "--no-pager",
			description: "Do not pipe output into a pager"
		},
		{
			name: "--no-ask-password",
			description: "Do not ask for system passwords"
		},
		{
			name: "--global",
			description: "Edit/enable/disable/mask default user unit files globally"
		},
		{
			name: "--runtime",
			description: "Edit/enable/disable/mask unit files temporarily until next reboot"
		},
		{
			name: ["-f", "--force"],
			description: "When enabling unit files, override existing symlinks. When shutting down, execute action immediately"
		},
		{
			name: "--preset-mode",
			description: "Apply only enable, only disable, or all presets",
			args: { name: "MODE" }
		},
		{
			name: "--root",
			description: "Edit/enable/disable/mask unit files in the specified root directory",
			args: { name: "PATH" }
		},
		{
			name: ["-n", "--lines"],
			description: "Number of journal entries to show",
			args: { name: "N" }
		},
		{
			name: ["-o", "--output"],
			description: "Change journal output mode",
			args: {
				name: "MODE",
				suggestions: [
					"short",
					"short-precise",
					"short-iso",
					"short-iso-precise",
					"short-full",
					"short-monotonic",
					"short-unix",
					"verbose",
					"export",
					"json",
					"json-pretty",
					"json-sse",
					"cat"
				]
			}
		},
		{
			name: "--firmware-setup",
			description: "Tell the firmware to show the setup menu on next boot"
		},
		{
			name: "--boot-loader-menu",
			description: "Boot into boot loader menu on next boot",
			args: { name: "TIME" }
		},
		{
			name: "--boot-loader-entry",
			description: "Boot into a specific boot loader entry on next boot",
			args: { name: "NAME" }
		},
		{
			name: "--plain",
			description: "Print unit dependencies as a list instead of a tree"
		},
		{
			name: "--timestamp",
			description: "Change format of printed timestamps",
			args: {
				name: "FORMAT",
				suggestions: [
					"pretty",
					"unix",
					"us",
					"utc",
					"us+utc"
				]
			}
		},
		{
			name: "--read-only",
			description: "Create read-only bind mount"
		},
		{
			name: "--mkdir",
			description: "Create directory before mounting, if missing"
		},
		{
			name: "--marked",
			description: "Restart/reload previously marked units"
		}
	]
};
//#endregion
export { completionSpec as default };
