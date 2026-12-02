/* eslint-disable no-undef */
// Annota — extension Zotero 7 → 10
// À la création d'un surlignage, exécute un prompt configurable sur le texte
// surligné et place la sortie du modèle dans le commentaire de l'annotation.

var Annota;

const PREF_BRANCH = "annota.";

// Commentaire temporaire affiché pendant l'appel réseau (écrit puis remplacé).
const PLACEHOLDER = "⏳ Generating…";

function getPref(key, fallback) {
	let val = Zotero.Prefs.get(PREF_BRANCH + key);
	return (val === undefined || val === null) ? fallback : val;
}

function log(msg) {
	Zotero.debug("[Annota] " + msg);
}

function toast(title, body, type = "default") {
	try {
		let pw = new Zotero.ProgressWindow({ closeOnClick: true });
		pw.changeHeadline(title);
		if (body) {
			let icon = type === "error"
				? "chrome://zotero/skin/cross.png"
				: "chrome://zotero/skin/tick.png";
			pw.addLines([body], [icon]);
		}
		pw.show();
		pw.startCloseTimer(type === "error" ? 6000 : 2500);
	}
	catch (e) {
		log("toast failed: " + e);
	}
}

Annota = {
	id: null,
	prefPaneID: null,
	version: null,
	rootURI: null,
	notifierID: null,
	inProgress: new Set(),

	// Il n'existe volontairement AUCUN prompt par défaut : chaque couleur de
	// surlignage a le sien, et une couleur sans prompt n'est pas traitée du tout.
	// C'est ce qui permet de n'activer la génération que sur certaines couleurs.
	//
	// Variables substituées à l'exécution :
	//   {{text}}        texte surligné (voir buildMessages pour le mode avancé)
	//   {{title}}       titre du document source
	//   {{authors}}     auteurs du document source (noms, séparés par des virgules)
	//   {{year}}        année du document source
	//   {{abstract}}    résumé du document source (tronqué selon les préférences)
	//   {{publication}} revue / ouvrage / actes
	//   {{page}}        page du passage surligné
	//   {{maxWords}}    réglage « longueur max »
	//   {{language}}    réglage « langue de sortie »
	// Des exemples de prompts sont fournis dans PROMPT-EXAMPLES.txt.

	// Palette de secours, si Zotero.Annotations.COLORS était indisponible.
	// Doit rester alignée sur chrome/content/zotero/xpcom/annotations.js.
	FALLBACK_COLORS: [
		{ hex: "#ffd400", name: "Yellow" },
		{ hex: "#ff6666", name: "Red" },
		{ hex: "#5fb236", name: "Green" },
		{ hex: "#2ea8e5", name: "Blue" },
		{ hex: "#a28ae5", name: "Purple" },
		{ hex: "#e56eee", name: "Magenta" },
		{ hex: "#f19837", name: "Orange" },
		{ hex: "#aaaaaa", name: "Gray" }
	],

	// Palette de surlignage lue directement depuis Zotero : elle reste ainsi
	// identique à celle du sélecteur de couleurs du lecteur, même si Zotero
	// la fait évoluer. Format source : [clé l10n, hex].
	get COLORS() {
		try {
			let raw = Zotero.Annotations && Zotero.Annotations.COLORS;
			if (Array.isArray(raw) && raw.length) {
				return raw.map(pair => ({
					hex: String(pair[1]).toLowerCase(),
					name: this.colorLabel(String(pair[0]).replace(/^general-/, ""))
				}));
			}
		}
		catch (e) {
			log("COLORS: lecture de la palette Zotero impossible, repli : " + e);
		}
		return this.FALLBACK_COLORS.map(c => ({ hex: c.hex, name: this.colorLabel(c.name) }));
	},

	// Nom d'une teinte dans la langue de l'interface (« yellow » → « Jaune »).
	colorLabel(raw) {
		let base = String(raw || "").toLowerCase();
		let key = "color." + base;
		let tr = this.t(key);
		return tr !== key ? tr : base.replace(/^./, m => m.toUpperCase());
	},

	// Prompts par couleur : { "#ff6666": "…", … }. Vide = utiliser le prompt par défaut.
	getColorPrompts() {
		try {
			let raw = String(getPref("colorPrompts", "") || "").trim();
			if (!raw) return {};
			let obj = JSON.parse(raw);
			return (obj && typeof obj === "object") ? obj : {};
		}
		catch (e) {
			log("colorPrompts illisible (JSON invalide), ignoré : " + e);
			return {};
		}
	},

	// Les zones encadrées (images, tableaux, parties de page) ont leurs propres
	// réglages par couleur, rangés dans le même JSON sous « image:#hex ».
	// Toute fonction qui reçoit une « couleur » accepte aussi cette clé.
	colorKey(color, type) {
		let hex = String(color || "").toLowerCase();
		return type === "image" ? "image:" + hex : hex;
	},

	isImageKey(color) {
		return String(color || "").startsWith("image:");
	},

	keyForItem(item) {
		return this.colorKey(item && item.annotationColor, item && item.annotationType);
	},

	hasImageEntries() {
		return Object.keys(this.getColorPrompts()).some(k => this.isImageKey(k) && this.getColorEntry(k));
	},

	// Réglage d'une couleur, normalisé : { prompt, trigger, template } ou null.
	// Rétrocompat : une valeur chaîne = { prompt, trigger: "auto", template: "" }.
	// trigger  "auto"   = génère à la création du surlignage
	//          "manual" = uniquement via le menu contextuel
	// template = gabarit du commentaire final ; vide = la réponse de l'IA seule.
	// Une couleur est active si elle a un prompt OU un gabarit (un gabarit sans
	// {{ai}} produit un commentaire entièrement déterministe, sans appel IA).
	getColorEntry(color) {
		if (!color) return null;
		let raw = this.getColorPrompts()[String(color).toLowerCase()];
		if (!raw) return null;
		if (typeof raw === "string") {
			return raw.trim()
				? { prompt: raw, trigger: "auto", template: "", fields: "", label: "" }
				: null;
		}
		if (typeof raw !== "object") return null;
		let prompt = String(raw.prompt || "");
		let template = String(raw.template || "");
		let fields = String(raw.fields || "");
		// Un libellé seul n'active pas une couleur : il nomme une configuration,
		// il n'en tient pas lieu. Sinon une couleur sans champ ni prompt
		// passerait pour configurée et ne produirait rien.
		if (!prompt.trim() && !template.trim() && !fields.trim()) return null;
		return {
			prompt,
			template,
			fields,
			fieldAI: this.normFieldAI(raw.fieldAI),
			label: String(raw.label || "").trim(),
			trigger: raw.trigger === "manual" ? "manual" : "auto"
		};
	},

	// Consigne propre à chaque champ : { nom: { prompt, auto } }. « auto » :
	// le champ est rempli dès la création de l'annotation ; sinon seulement à
	// la demande (bouton IA de la carte, menu contextuel).
	normFieldAI(raw) {
		let out = {};
		if (!raw || typeof raw !== "object") return out;
		for (let k of Object.keys(raw)) {
			let v = raw[k];
			if (!v || typeof v !== "object") continue;
			out[k] = { prompt: String(v.prompt || ""), auto: v.auto === true };
		}
		return out;
	},

	// Champs dotés d'une consigne propre (hors type « ai », qui porte la sienne
	// dans la définition du champ) : { nom: { prompt, auto } }.
	fieldPrompts(entry) {
		let fa = (entry && entry.fieldAI) || {};
		let out = {};
		for (let f of this.parseFieldSchema(entry && entry.fields)) {
			if (f.type === "ai") continue;
			let c = fa[f.name];
			if (c && String(c.prompt || "").trim()) out[f.name] = c;
		}
		return out;
	},

	// Mode « une consigne par champ » : dès qu'un champ a la sienne. Le prompt
	// de la couleur n'est plus alors qu'un préambule commun, et un champ sans
	// consigne n'est jamais rempli par le modèle.
	perFieldMode(entry) {
		return Object.keys(this.fieldPrompts(entry)).length > 0;
	},

	// Champs que le modèle sait remplir un par un (bouton IA de chaque champ
	// dans la carte) : ceux qui ont leur consigne, ou, avec un ancien prompt
	// général, tous les champs saisissables.
	aiFillableFields(entry) {
		if (!entry) return [];
		let fp = this.fieldPrompts(entry);
		if (Object.keys(fp).length) return Object.keys(fp);
		if (this.entryFillsFields(entry)) {
			return this.parseFieldSchema(entry.fields).filter(f => f.type !== "ai").map(f => f.name);
		}
		return [];
	},

	// Un champ « ai » est-il rempli à la création ? Oui, sauf case décochée.
	_aiFieldAuto(entry, f) {
		let c = entry && entry.fieldAI && entry.fieldAI[f.name];
		return !c || c.auto !== false;
	},

	// ---- Champs personnalisés par couleur ----
	//
	// Syntaxe, une ligne par champ :  nom | Libellé | type | options
	//   type ∈ text (défaut) | textarea | check | select
	//   options : pour « select », les choix séparés par des virgules.
	// Chaque champ devient une variable {{nom}} dans le prompt ET le gabarit.
	// Les noms réservés (variables intégrées) sont ignorés pour éviter qu'un
	// champ n'écrase silencieusement {{text}}, {{comment}}, etc.
	RESERVED_VARS: [
		"text", "comment", "title", "authors", "year", "abstract",
		"publication", "page", "references", "maxWords", "language", "ai"
	],

	// Mises en forme reconnues, appliquées à la valeur du champ dans le
	// commentaire final. « plain » laisse le texte tel quel.
	FORMATS: {
		plain: v => v,
		bold: v => "<b>" + v + "</b>",
		italic: v => "<i>" + v + "</i>",
		bolditalic: v => "<b><i>" + v + "</i></b>",
		underline: v => "<u>" + v + "</u>"
	},

	_normFormat(w) {
		let k = String(w || "").toLowerCase().replace(/[\s_-]/g, "");
		// Une colonne vide n'est PAS un format : sans cela « plain » serait
		// retenu et la colonne précédente ne serait jamais examinée.
		if (!k) return null;
		if (k === "gras") k = "bold";
		if (k === "italique") k = "italic";
		if (k === "normal") k = "plain";
		if (k === "souligne" || k === "souligné") k = "underline";
		return Object.prototype.hasOwnProperty.call(this.FORMATS, k) ? k : null;
	},

	// À quoi sert chaque nom réservé : le dire vaut mieux que « nom réservé »,
	// qui n'apprend rien à qui vient de perdre un champ.
	RESERVED_HINTS: {
		text: "the highlighted passage",
		comment: "the comment already in the annotation",
		title: "the document title",
		authors: "the document authors",
		year: "the document year",
		abstract: "the document abstract",
		publication: "the journal, book or proceedings",
		page: "the page of the passage",
		references: "works cited inside the passage",
		maxWords: "your length setting",
		language: "your language setting",
		ai: "the model's reply"
	},

	// Un nom de repli toujours valide et prévisible : « page » → « myPage ».
	suggestName(name) {
		return "my" + String(name).replace(/^./, m => m.toUpperCase());
	},

	// Relit un schéma de champs et signale ce qui sera ignoré ou mal compris.
	// parseFieldSchema, lui, se tait et continue : c'est le bon comportement à
	// l'exécution, mais dans les réglages il faut le dire. Renvoie une liste de
	// { line, level, message } — « error » = ce que vous écrivez ne sera pas
	// appliqué, « warn » = appliqué autrement que prévu.
	validateFieldSchema(raw) {
		let out = [], seen = new Map();
		let lines = String(raw || "").split("\n");
		const TYPES = ["text", "textarea", "check", "select", "ai"];

		for (let i = 0; i < lines.length; i++) {
			let line = lines[i].trim();
			if (!line || line.startsWith("#")) continue;
			let n = i + 1;
			let parts = line.split("|").map(x => x.trim());
			let rawName = parts[0] || "";
			let name = rawName.replace(/[^\w]/g, "");

			if (!name) {
				out.push({ line: n, level: "error",
					message: this.t("lint.noname") });
				continue;
			}
			if (name !== rawName) {
				out.push({ line: n, level: "warn",
					message: this.t("lint.renamed", { raw: rawName, name }) });
			}
			if (this.RESERVED_VARS.includes(name)) {
				out.push({ line: n, level: "error",
					message: this.t("lint.reserved", { name,
						hint: this.t(this.RESERVED_HINTS[name] ? "hint." + name : "hint.reserved"),
						suggest: this.suggestName(name) }) });
				continue;
			}
			if (seen.has(name)) {
				out.push({ line: n, level: "error",
					message: this.t("lint.dup", { name, line: seen.get(name) }) });
			}
			else seen.set(name, n);

			let type = (parts[2] || "").toLowerCase();
			if (parts[2] && !TYPES.includes(type)) {
				out.push({ line: n, level: "warn",
					message: this.t("lint.type", { type: parts[2] }) });
			}

			// Reproduit la lecture des colonnes 4 et 5 de parseFieldSchema.
			let col4 = parts[3] || "", col5 = parts[4] || "";
			let format = this._normFormat(col5);
			let extra = col4;
			if (!format) {
				let asFormat = this._normFormat(col4);
				if (asFormat && type !== "ai" && !(type === "select" && col4.includes(","))) {
					extra = "";
				}
			}
			if (col5 && !format) {
				out.push({ line: n, level: "warn",
					message: this.t("lint.format", { fmt: col5 }) });
			}
			if (type === "select" && !extra.split(",").map(x => x.trim()).filter(Boolean).length) {
				out.push({ line: n, level: "warn",
					message: this.t("lint.select") });
			}
			if (type === "ai" && !extra.trim()) {
				out.push({ line: n, level: "error",
					message: this.t("lint.ai") });
			}
		}
		return out;
	},

	// Variables employées dans un prompt ou une disposition qui ne correspondent
	// ni à un champ déclaré ni à une variable intégrée : presque toujours une
	// faute de frappe, et elles se substituent en silence par du vide.
	validateVariables(where, tpl, schema) {
		let known = this.RESERVED_VARS.concat(schema.map(f => f.name));
		let seen = new Set(), out = [];
		String(tpl || "").replace(/\{\{\s*(\w+)\s*\}\}/g, (m, name) => {
			if (!known.includes(name) && !seen.has(name)) {
				seen.add(name);
				out.push({ line: 0, level: "warn",
					message: this.t("lint.unknownvar", { where, var: "{{" + name + "}}" }) });
			}
			return m;
		});
		return out;
	},

	// Contrôle complet d'une couleur, pour le panneau de réglages.
	lintColorEntry(entry) {
		entry = entry || {};
		let out = this.validateFieldSchema(entry.fields);
		let schema = this.parseFieldSchema(entry.fields);
		out = out.concat(this.validateVariables(this.t("lint.where.prompt"), entry.prompt, schema));
		out = out.concat(this.validateVariables(this.t("lint.where.layout"), entry.template, schema));
		let fa = entry.fieldAI || {};
		for (let f of schema) {
			if (fa[f.name] && fa[f.name].prompt) {
				out = out.concat(this.validateVariables(f.label || f.name, fa[f.name].prompt, schema));
			}
		}

		// {{ai}} n'a de sens que dans la disposition.
		if (/\{\{\s*ai\s*\}\}/.test(String(entry.prompt || ""))) {
			out.push({ line: 0, level: "warn",
				message: this.t("lint.aiprompt") });
		}
		return out;
	},

	// Syntaxe :  nom | Libellé | type | options | format
	// Le format peut occuper la 4e OU la 5e colonne : s'il est reconnu en 4e,
	// c'est un format, sinon ce sont les options (choix d'un « select », ou
	// consigne d'un champ « ai »). Cela garde la compatibilité ascendante.
	parseFieldSchema(raw) {
		let out = [];
		for (let line of String(raw || "").split("\n")) {
			line = line.trim();
			if (!line || line.startsWith("#")) continue;
			let parts = line.split("|").map(x => x.trim());
			let name = (parts[0] || "").replace(/[^\w]/g, "");
			if (!name) continue;
			if (this.RESERVED_VARS.includes(name)) {
				log("champ « " + name + " » ignoré : nom réservé");
				continue;
			}
			let type = (parts[2] || "text").toLowerCase();
			if (!["text", "textarea", "check", "select", "ai"].includes(type)) type = "text";

			let col4 = parts[3] || "", col5 = parts[4] || "";
			let format = this._normFormat(col5);
			let extra = col4;
			if (!format) {
				// Pas de 5e colonne : la 4e est-elle un format connu ?
				let asFormat = this._normFormat(col4);
				// Un champ « ai » garde sa consigne en 4e colonne.
				if (asFormat && type !== "ai" && !(type === "select" && col4.includes(","))) {
					format = asFormat;
					extra = "";
				}
			}

			out.push({
				name,
				label: parts[1] || name,
				type,
				format: format || "plain",
				// « select » : liste de choix. « ai » : consigne envoyée au modèle.
				options: type === "select"
					? extra.split(",").map(x => x.trim()).filter(Boolean) : [],
				prompt: type === "ai" ? extra : ""
			});
		}
		return out;
	},

	// Disposition par défaut quand une couleur a des champs mais aucun gabarit :
	// une ligne par champ, dans l'ordre déclaré, le balisage de mise en forme
	// étant intégré au gabarit lui-même. Ainsi {{nom}} reste la valeur brute et
	// il n'y a jamais de double balisage si l'on écrit sa propre disposition.
	defaultLayoutFromFields(schema) {
		return schema.map(f => {
			let fn = this.FORMATS[f.format] || this.FORMATS.plain;
			return fn("{{" + f.name + "}}");
		}).join("\n");
	},

	// Gabarit effectif d'une couleur : celui saisi, sinon celui déduit des champs.
	effectiveTemplate(entry) {
		let tpl = String((entry && entry.template) || "").trim();
		if (tpl) return tpl;
		let schema = this.parseFieldSchema(entry && entry.fields);
		return schema.length ? this.defaultLayoutFromFields(schema) : "";
	},

	// Nom que vous avez donné à cette couleur (« Objection », « Méthode »…).
	// Le nom Zotero de la teinte reste utilisé partout ailleurs : il désigne la
	// pastille à cliquer, alors que le libellé désigne ce qu'on est en train de
	// faire.
	labelForColor(color) {
		let entry = this.getColorEntry(color);
		return entry ? (entry.label || "") : "";
	},

	fieldsForColor(color) {
		let entry = this.getColorEntry(color);
		return entry ? this.parseFieldSchema(entry.fields) : [];
	},

	// Faut-il une réponse d'IA pour LE COMMENTAIRE ENTIER ?
	// Aucun gabarit ni champ → oui (la réponse EST le commentaire).
	// Gabarit contenant {{ai}} → oui. Sinon → non : les champs suffisent.
	entryNeedsAI(entry) {
		if (!entry) return false;
		let tpl = this.effectiveTemplate(entry);
		if (!tpl) return true;
		return /\{\{\s*ai\s*\}\}/.test(tpl);
	},

	// Un champ de type « ai » réclame le modèle même si le commentaire, lui,
	// est monté à partir des champs saisis.
	entryHasAIFields(entry) {
		return this.parseFieldSchema(entry && entry.fields).some(f => f.type === "ai");
	},

	// Le prompt de la couleur sert-il à RENSEIGNER LES CHAMPS ?
	// C'est le cas dès qu'une couleur a des champs et un prompt sans que la
	// disposition réclame {{ai}} : la réponse du modèle n'est alors pas un
	// commentaire libre, elle est contrainte aux champs déclarés.
	entryFillsFields(entry) {
		if (!entry || !String(entry.prompt || "").trim()) return false;
		if (this.entryNeedsAI(entry)) return false;   // la réponse EST le commentaire
		if (this.perFieldMode(entry)) return false;   // chaque champ a sa consigne
		return this.parseFieldSchema(entry.fields).some(f => f.type !== "ai");
	},

	// Champs que le modèle doit renseigner : ceux restés vides. Les champs
	// « ai » ont leur propre consigne et sont traités à part.
	fieldsToFill(schema, values) {
		return schema.filter(f => f.type !== "ai"
			&& !String((values && values[f.name]) || "").trim());
	},

	// Le fournisseur est-il sollicité, à un titre ou à un autre ?
	entryUsesProvider(entry) {
		return this.entryNeedsAI(entry) || this.entryHasAIFields(entry)
			|| this.entryFillsFields(entry) || this.perFieldMode(entry);
	},

	// Sera-t-il sollicité POUR CETTE annotation ? entryUsesProvider décrit la
	// couleur en général ; ici on tient compte de ce qui a déjà été saisi, car
	// un formulaire entièrement rempli ne laisse rien à demander au modèle.
	// trigger « auto » : à la création de l'annotation, seuls comptent les
	// champs réglés sur « automatique ».
	willCallProvider(entry, values, trigger) {
		if (!entry) return false;
		if (this.entryNeedsAI(entry)) return true;
		let schema = this.parseFieldSchema(entry.fields);
		let empty = f => !String((values && values[f.name]) || "").trim();
		if (schema.some(f => f.type === "ai" && f.prompt.trim() && empty(f)
				&& (trigger !== "auto" || this._aiFieldAuto(entry, f)))) return true;
		let fp = this.fieldPrompts(entry);
		if (schema.some(f => fp[f.name] && empty(f)
				&& (trigger !== "auto" || fp[f.name].auto))) return true;
		return this.entryFillsFields(entry)
			&& this.fieldsToFill(schema, values).length > 0;
	},

	// Prompt configuré pour cette couleur, ou "" si la couleur n'en a pas.
	getPromptForColor(color) {
		let entry = this.getColorEntry(color);
		return entry ? entry.prompt : "";
	},

	// Fournisseur actif : "openai" (Mistral ou tout endpoint compatible),
	// "ollama" (local), "cli" (Claude Code local), "apple" (Apple Intelligence).
	// Fournisseurs reconnus. Un appel peut en imposer un (la discussion a son
	// propre réglage), sinon c'est celui des annotations qui s'applique.
	PROVIDERS: ["openai", "ollama", "cli", "apple"],

	provider(override) {
		if (override && this.PROVIDERS.includes(override)) return override;
		let p = String(getPref("provider", "")).trim();
		if (p === "openai" || p === "ollama" || p === "cli" || p === "apple") return p;
		// Rétrocompat avec l'ancienne case à cocher.
		return getPref("useClaudeCLI", false) ? "cli" : "openai";
	},

	// Réglages du chemin compatible OpenAI (Mistral distant ou Ollama local).
	chatConfig(override) {
		if (this.provider(override) === "ollama") {
			return {
				endpoint: String(getPref("ollamaEndpoint",
					"http://localhost:11434/v1/chat/completions")).trim(),
				model: String(getPref("ollamaModel", "llama3.1")).trim() || "llama3.1",
				apiKey: "",          // Ollama n'exige aucune clé
				requiresKey: false
			};
		}
		return {
			endpoint: String(getPref("endpoint",
				"https://api.mistral.ai/v1/chat/completions")).trim(),
			model: String(getPref("model", "mistral-large-latest")).trim()
				|| "mistral-large-latest",
			apiKey: String(getPref("apiKey", "")).trim(),
			requiresKey: true
		};
	},

	// Vérifie que le fournisseur choisi est prêt ; renvoie un message ou null.
	providerReadyError(override) {
		let p = this.provider(override);
		if (p === "apple") {
			// Disponibilité réellement vérifiée au premier appel (compilation).
			return null;
		}
		if (p === "cli") {
			return String(getPref("cliPath", "claude")).trim()
				? null : this.t("err.cli.path");
		}
		let cfg = this.chatConfig(p);
		if (!cfg.endpoint) {
			return this.t(p === "ollama" ? "err.endpoint.ollama" : "err.endpoint");
		}
		if (cfg.requiresKey && !cfg.apiKey) {
			return this.t("err.key");
		}
		return null;
	},

	// ---- Langue de l'interface ----
	// uiLanguage : "auto" (langue de Zotero), "en" ou "fr".
	lang() {
		let p = String(getPref("uiLanguage", "auto") || "auto");
		if (p === "en" || p === "fr") return p;
		let loc = "";
		try { loc = String(Zotero.locale || ""); } catch (e) {}
		return /^fr/i.test(loc) ? "fr" : "en";
	},

	get i18n() {
		return (typeof AnnotaI18n !== "undefined" && AnnotaI18n) || null;
	},

	// Texte traduit ; {nom} est remplacé par vars.nom. Repli : anglais, puis
	// la clé elle-même (visible, donc repérable).
	t(key, vars) {
		let d = this.i18n || {};
		let s = d[this.lang()] && d[this.lang()][key];
		if (s == null) s = d.en && d.en[key];
		if (s == null) s = key;
		if (!vars) return s;
		return String(s).replace(/\{(\w+)\}/g, (m, k) =>
			Object.prototype.hasOwnProperty.call(vars, k) ? String(vars[k]) : m);
	},

	// Langue changée : menus et panneau de discussion sont reconstruits.
	relocalize() {
		for (let win of Zotero.getMainWindows()) {
			try {
				this.removeFromWindow(win);
				this.addToWindow(win);
				if (AnnotaChat) AnnotaChat.relocalizeWindow(win);
			}
			catch (e) { log("relocalize: " + e); }
		}
	},

	init({ id, version, rootURI }) {
		this.id = id;
		this.version = version;
		this.rootURI = rootURI;
	},

	registerNotifier() {
		this.notifierID = Zotero.Notifier.registerObserver(
			this.notifierCallback,
			["item"],
			"annota"
		);
		log("Notifier registered (id=" + this.notifierID + ")");
	},

	unregisterNotifier() {
		if (this.notifierID) {
			Zotero.Notifier.unregisterObserver(this.notifierID);
			this.notifierID = null;
		}
	},

	notifierCallback: {
		notify(event, type, ids, _extraData) {
			// On ne réagit qu'à la CRÉATION d'items. Il n'y a pas d'interrupteur
			// global : handleItem() ne génère que pour les couleurs réglées sur
			// « auto ». Tout mettre sur « à la demande » désactive l'automatique.
			if (event !== "add" || type !== "item") return;
			let t0 = Date.now();
			for (let id of ids) {
				// fire-and-forget : ne pas bloquer la transaction Zotero
				Annota.handleItem(id, t0).catch(e => log("handleItem: " + e));
			}
		}
	},

	targetTypes() {
		let types = ["highlight"];
		if (getPref("alsoUnderline", false)) types.push("underline");
		if (this.hasImageEntries()) types.push("image");
		return types;
	},

	async handleItem(id, notifiedAt) {
		if (this.inProgress.has(id)) return;
		let tEnter = Date.now();

		let item;
		try {
			item = await Zotero.Items.getAsync(id);
		}
		catch (e) {
			return;
		}
		if (!item || !item.isAnnotation || !item.isAnnotation()) return;

		if (!this.targetTypes().includes(item.annotationType)) return;

		// Bibliothèque en lecture seule ? on ignore.
		if (item.library && item.library.editable === false) return;

		// Annotation arrivée par la synchronisation (faite sur une tablette, un
		// autre ordinateur, zotero.org) : ce n'est pas une création ici, rien
		// ne se déclenche. Zotero la marque « synced » avant de l'enregistrer ;
		// sa date d'ajout, ancienne, le confirme quand ce drapeau manque.
		if (item.synced) {
			log("annotation " + id + " ignorée : reçue par synchronisation");
			return;
		}
		let added = Date.parse(String(item.dateAdded || "").replace(" ", "T") + "Z");
		if (added && Date.now() - added > 10 * 60 * 1000) {
			log("annotation " + id + " ignorée : créée il y a plus de dix minutes");
			return;
		}

		// Zone encadrée : pas de texte sélectionné, on lit celui que la zone
		// contient (PDF ouvert dans le lecteur).
		let isImage = item.annotationType === "image";
		let key = this.keyForItem(item);
		let text = isImage ? "" : (item.annotationText || "").trim();
		if (!text && !isImage) return;

		// Mode 1 (automatique) : ne se déclenche que si la couleur a un prompt
		// ET que ce prompt est réglé sur « auto ». Les couleurs « manuel » ne
		// réagissent qu'au menu contextuel. Couleur sans prompt = ignorée.
		let entry = this.getColorEntry(key);
		if (!entry) {
			log("annotation " + id + " ignorée : couleur " + item.annotationColor
				+ " sans prompt, gabarit ni champs");
			return;
		}
		// Sert de couleur par défaut au prochain formulaire de sélection : on
		// surligne rarement une seule fois dans la même couleur.
		if (!isImage) this._lastColor = item.annotationColor;

		// Un formulaire rempli dans le popup de sélection VAUT demande explicite :
		// on exécute même sur une couleur réglée sur « à la demande », sinon la
		// saisie serait silencieusement perdue à la validation.
		let pending = isImage ? null : this.peekPendingFields(text);
		let filled = this._hasFilledValues(pending);
		// Une consigne par champ : chaque champ porte son propre déclenchement,
		// celui de la couleur ne s'applique plus.
		let perField = this.perFieldMode(entry);
		if (perField && !filled && !this.willCallProvider(entry, pending, "auto")) {
			log("annotation " + id + " ignorée : aucun champ en remplissage automatique");
			return;
		}
		if (!perField && entry.trigger !== "auto" && !filled) {
			log("annotation " + id + " ignorée : couleur en mode « à la demande »"
				+ " et aucun champ saisi");
			return;
		}

		// Commentaire déjà saisi (paraphrase manuelle) : capturé avant tout,
		// pour la variable {{comment}} et pour respecter « ne pas écraser ».
		let existing = (item.annotationComment || "").trim();
		let overwrite = getPref("overwrite", false);
		if (existing && !overwrite) return;

		// Un commentaire monté à la main n'appelle aucun modèle : inutile
		// d'exiger une clé API ou le CLI dans ce cas. On raisonne sur CETTE
		// annotation (willCallProvider), pas sur la couleur en général, car un
		// formulaire entièrement rempli ne laisse rien à demander.
		let callsProvider = this.willCallProvider(entry, pending, "auto");
		if (isImage && callsProvider) {
			text = await this.areaText(item);
			if (!text) {
				log("zone " + id + " : aucun texte lisible, champs laissés à la saisie");
				return;
			}
		}
		let noAI = false;
		if (callsProvider) {
			let notReady = this.providerReadyError();
			if (notReady) {
				toast("Annota", notReady, "error");
				// Sans modèle, la saisie s'écrit quand même.
				if (!filled) return;
				noAI = true;
			}
		}

		this.inProgress.add(id);
		let usedPlaceholder = false;
		// Valeurs saisies dans le popup de sélection juste avant validation.
		// Prises tout de suite : une autre sélection pourrait les remplacer.
		let fields = isImage ? {} : Object.assign({}, this.takePendingFields(text) || {});
		let ctx = this.getContext(item);
		// Dernier commentaire écrit ici, pour reconnaître une retouche faite
		// par l'utilisateur pendant que le modèle travaille.
		let written = existing;
		// La saisie seule, mise en forme sans le modèle.
		let writeTyped = async () => {
			let it = await Zotero.Items.getAsync(id);
			if (!it) return;
			let typed = this.composeFields(entry, { text, ctx, comment: existing, values: fields });
			if (!typed.trim()) return;
			this.rememberFields(it, { values: fields, refs: ctx.references || "" }, typed);
			it.annotationComment = typed;
			await it.saveTx();
			written = typed;
		};
		try {
			// La saisie apparaît aussitôt ; le modèle complète ensuite. Elle
			// n'attend plus sa réponse, et ne dépend plus de sa réussite.
			if (filled && (noAI || !this.entryNeedsAI(entry))) {
				await writeTyped();
				if (noAI) return;
			}
			else if (getPref("showPlaceholder", true) && callsProvider) {
				item.annotationComment = PLACEHOLDER;
				await item.saveTx();
				usedPlaceholder = true;
				written = PLACEHOLDER;
			}

			let tBuild = Date.now();
			// Résolution des références différée : buildComment ne l'appelle que
			// si le commentaire ou le modèle s'en sert. Elle ouvre le PDF et en
			// parcourt les liens, ce qui se paie en secondes.
			let built = {};
			let comment = await this.buildComment({
				text, ctx, color: key, comment: existing, fields, trigger: "auto",
				getRefs: () => this.getReferences(item, text), out: built
			});
			if (comment === null) return;
			// Un commentaire vide signifie que rien n'a pu être produit (champs
			// perdus, gabarit sans contenu) : ne pas écraser pour autant.
			if (!String(comment).trim()) {
				log("rien à écrire pour l'annotation " + id + " (résultat vide)");
				// Un vide APRÈS un appel au modèle est un échec, pas un choix :
				// on le signale. Un vide sans appel (couleur non configurée,
				// formulaire laissé vierge) n'a rien d'anormal.
				if (callsProvider) await this.markFailed(id, "résultat vide");
				return;
			}

			// Recharger l'item au cas où il aurait changé pendant l'appel réseau.
			let fresh = await Zotero.Items.getAsync(id);
			if (!fresh) return;
			let now = String(fresh.annotationComment || "").trim();
			if (now && now !== written.trim()) {
				// Retouché entre-temps : on complète ce qui est resté vide, sans
				// rien remplacer. Commentaire libre : on n'y touche pas.
				let cur = AnnotaCardFields && AnnotaCardFields.valuesOf(fresh);
				if (!cur || this.entryNeedsAI(entry)) {
					log("annotation " + id + " retouchée pendant la génération : conservée");
					return;
				}
				let merged = Object.assign({}, cur);
				for (let n of Object.keys(built.values || {})) {
					let typed = String(fields[n] || "").trim();
					if (!typed && !String(merged[n] || "").trim()) merged[n] = built.values[n];
				}
				built.values = merged;
				comment = this.composeFields(entry, { text, ctx, comment: existing, values: merged });
			}
			this.rememberFields(fresh, built, comment);
			fresh.annotationComment = comment;
			this.setFailedTag(fresh, false);   // succès : l'échec précédent s'efface
			let tSave = Date.now();
			await fresh.saveTx();
			tSave = Date.now() - tSave;

			// Relevé complet : c'est la seule façon de distinguer ce qu'Annota
			// consomme de ce qu'elle attend. « notif » = délai entre l'événement
			// de création et notre prise en main (Zotero et les autres modules),
			// « écriture » = durée de la transaction, qui peut être mise en file
			// derrière d'autres travaux en cours.
			let t = this._timings || { refs: 0, ai: 0, build: 0 };
			log("annotation " + id + " — relevé : notif="
				+ (notifiedAt ? tEnter - notifiedAt : 0) + " ms, prépa="
				+ (tBuild - tEnter) + " ms, refs=" + t.refs + " ms, ia=" + t.ai
				+ " ms, écriture=" + tSave + " ms, total Annota="
				+ (Date.now() - tEnter) + " ms");
		}
		catch (e) {
			log("Generation error: " + e);
			toast("Annota", this.t("gen.failed", { msg: e.message || e }), "error");
			// Échec du modèle : ce qui a été tapé est gardé.
			if (filled && (written === existing || written === PLACEHOLDER)) {
				try { await writeTyped(); }
				catch (e2) { log("saisie non écrite : " + e2); }
			}
			await this.markFailed(id, String(e.message || e));
		}
		finally {
			// Le texte d'attente ne doit jamais rester : échec, résultat vide ou
			// couleur sans rien à produire, il est effacé s'il est encore là.
			if (usedPlaceholder) {
				try {
					let fresh = await Zotero.Items.getAsync(id);
					if (fresh && (fresh.annotationComment || "").trim() === PLACEHOLDER) {
						fresh.annotationComment = "";
						await fresh.saveTx();
					}
				}
				catch (e2) { /* ignore */ }
			}
			this.inProgress.delete(id);
		}
	},

	// ---- Échecs visibles ----
	//
	// Un appel raté laissait un surlignage sans commentaire : rien ne le
	// distinguait d'un surlignage volontairement nu, et on ne s'en apercevait
	// qu'en relisant. On pose donc une étiquette sur l'annotation — visible
	// dans le lecteur, cherchable dans la bibliothèque, et point d'entrée du
	// « Retry failed comments » du menu contextuel.
	failedTag() {
		if (!getPref("markFailures", true)) return "";
		return String(getPref("failedTag", "annota-failed") || "").trim();
	},

	hasFailedTag(item) {
		let tag = this.failedTag();
		try { return !!tag && typeof item.hasTag === "function" && item.hasTag(tag); }
		catch (e) { return false; }
	},

	// Pose l'étiquette SANS enregistrer : l'appelant groupe avec sa propre
	// écriture quand il en a une, pour ne pas provoquer deux rafraîchissements.
	setFailedTag(item, on) {
		let tag = this.failedTag();
		if (!tag) return false;
		try {
			let has = this.hasFailedTag(item);
			if (on && !has) { item.addTag(tag, 0); return true; }
			if (!on && has) { item.removeTag(tag); return true; }
		}
		catch (e) {
			log("setFailedTag: " + e);
		}
		return false;
	},

	async markFailed(id, why) {
		if (!this.failedTag()) return;
		try {
			let fresh = await Zotero.Items.getAsync(id);
			if (fresh && this.setFailedTag(fresh, true)) {
				await fresh.saveTx();
				log("annotation " + id + " marquée en échec : " + why);
			}
		}
		catch (e) {
			log("markFailed: " + e);
		}
	},

	// Tronque une chaîne à `max` caractères (0/absent = pas de limite).
	truncate(s, max) {
		s = String(s || "").trim();
		if (!max || s.length <= max) return s;
		return s.slice(0, max).trim() + "…";
	},

	// Métadonnées du document source, pour les variables {{title}}, {{authors}},
	// {{year}}, {{abstract}}, {{publication}}, {{page}}.
	getContext(item) {
		let ctx = {
			title: "", authors: "", year: "",
			abstract: "", publication: "", page: ""
		};
		try {
			// Page de l'annotation (telle qu'affichée dans le PDF).
			ctx.page = item.annotationPageLabel || "";

			let parent = item.parentItem;               // pièce jointe (PDF)
			let top = (parent && parent.parentItem) ? parent.parentItem : parent;
			if (top && typeof top.getField === "function") {
				ctx.title = top.getField("title") || "";
				ctx.publication = top.getField("publicationTitle")
					|| top.getField("bookTitle")
					|| top.getField("proceedingsTitle")
					|| "";

				let maxAbs = parseInt(getPref("maxAbstractChars", 1200), 10);
				if (isNaN(maxAbs)) maxAbs = 1200;
				ctx.abstract = this.truncate(top.getField("abstractNote") || "", maxAbs);

				let ym = String(top.getField("date") || "").match(/\d{4}/);
				if (ym) ctx.year = ym[0];

				let creators = (typeof top.getCreators === "function") ? top.getCreators() : [];
				ctx.authors = creators
					.map(c => c.lastName || c.name || "")
					.filter(Boolean)
					.join(", ");
			}
		}
		catch (e) {
			log("getContext: " + e);
		}
		return ctx;
	},

	// ---- Résolution des références citées dans le passage ----
	//
	// Quand le passage contient « [1] » ou « (Moulin, 1999) », on va chercher
	// l'entrée bibliographique correspondante DANS LE PDF (section References)
	// et on la transmet à l'IA. Le texte du PDF est extrait via
	// Zotero.PDFWorker.getFullText puis mis en cache par pièce jointe.
	//
	// Limite assumée : suppose que la bibliographie est présente comme texte
	// dans le PDF. Sinon on renvoie "" et rien ne change.

	_fullTextCache: new Map(),

	// Détecte les appels de citation dans le passage surligné.
	detectCitationMarkers(text) {
		let numbers = new Set();
		let authorYears = [];
		let seen = new Set();
		let m;

		// Numériques : [1] [1,2] [1-3] [1, 2, 5–7]
		let numRe = /\[([\d\s,;‐-―-]+)\]/g;
		while ((m = numRe.exec(text)) !== null) {
			if (!/\d/.test(m[1])) continue;
			for (let part of m[1].split(/[,;]/)) {
				part = part.trim();
				let range = part.match(/^(\d{1,3})\s*[‐-―-]\s*(\d{1,3})$/);
				if (range) {
					let a = parseInt(range[1], 10), b = parseInt(range[2], 10);
					if (b >= a && b - a < 30) for (let i = a; i <= b; i++) numbers.add(i);
				}
				else if (/^\d{1,3}$/.test(part)) numbers.add(parseInt(part, 10));
			}
		}

		let pushAY = (author, year) => {
			author = String(author).trim().replace(/\s+/g, " ");
			let key = author.toLowerCase() + "|" + year;
			if (author && !seen.has(key)) { seen.add(key); authorYears.push({ author, year }); }
		};

		// Auteur-année entre parenthèses : (Moulin, 1999 ; Jacques et al., 2009)
		let parenRe = /\(([^()]{3,200})\)/g;
		while ((m = parenRe.exec(text)) !== null) {
			for (let chunk of m[1].split(/;/)) {
				let ay = chunk.match(
					/([\p{Lu}][\p{L}'’-]+(?:\s+(?:et\s+al\.?|and|&|y|und)\s*[\p{L}'’-]*)?)[,\s]+((?:1[6-9]|20)\d{2})[a-z]?/u);
				if (ay) pushAY(ay[1], ay[2]);
			}
		}

		// Auteur-année narratif : Moulin (1999), Jacques et al. (2009)
		let narrRe = /([\p{Lu}][\p{L}'’-]+(?:\s+(?:et\s+al\.?|and|&)\s*[\p{L}'’-]*)?)\s*\(((?:1[6-9]|20)\d{2})[a-z]?\)/gu;
		while ((m = narrRe.exec(text)) !== null) pushAY(m[1], m[2]);

		return { numbers: Array.from(numbers).sort((a, b) => a - b), authorYears };
	},

	// Texte intégral du PDF parent, mis en cache par pièce jointe.
	async getAttachmentFullText(item) {
		try {
			let att = item.parentItem;   // l'annotation appartient à la pièce jointe
			if (!att || !att.isPDFAttachment || !att.isPDFAttachment()) return "";
			if (this._fullTextCache.has(att.id)) return this._fullTextCache.get(att.id);

			let res = await Zotero.PDFWorker.getFullText(att.id, null);
			let text = (res && res.text) ? String(res.text) : "";
			// Cache borné : quelques documents en mémoire au plus.
			if (this._fullTextCache.size > 5) {
				this._fullTextCache.delete(this._fullTextCache.keys().next().value);
			}
			this._fullTextCache.set(att.id, text);
			return text;
		}
		catch (e) {
			log("getAttachmentFullText: " + e);
			return "";
		}
	},

	// Isole la section bibliographique (dernière occurrence d'un titre connu).
	findBibliographySection(fullText) {
		if (!fullText) return "";
		let re = /\b(references?|bibliograph(?:y|ie)|works\s+cited|literature\s+cited|r[eé]f[eé]rences?(?:\s+bibliographiques)?|referencias|refer[eê]ncias|literaturverzeichnis)\b\s*:?/gi;
		let last = -1, m;
		let floor = Math.floor(fullText.length * 0.4);   // seconde partie du document
		while ((m = re.exec(fullText)) !== null) {
			if (m.index >= floor) last = m.index + m[0].length;
		}
		return last < 0 ? "" : fullText.slice(last);
	},

	// Coupe au début de l'entrée bibliographique SUIVANTE.
	//
	// Dans le texte extrait d'un PDF, les entrées se suivent souvent sans retour
	// à la ligne : « …(last accessed 2023). Haddaway, N.R., P. Woodcock… ».
	// Se fier au saut de ligne laissait donc déborder l'entrée voisine.
	// On repère « ponctuation + espace » suivi d'un début d'entrée :
	//   - « Nom, X. »  (nom de famille puis initiale) ;
	//   - « [12] »     (bibliographie numérotée).
	// Le seuil minKeep protège le début de l'entrée courante.
	_cutAtNextEntry(s, minKeep = 40) {
		s = String(s);
		let re = /[.!?)\]]\s+(\[\d{1,3}\]|\p{Lu}[\p{L}'’-]+,\s+\p{Lu}\.)/gu;
		let m;
		while ((m = re.exec(s)) !== null) {
			let idx = m.index + m[0].indexOf(m[1]);
			if (idx >= minKeep) return s.slice(0, idx).trim();
		}
		return s;
	},

	// Coupe une entrée trop longue proprement.
	_trimEntry(s, max = 320) {
		s = String(s).replace(/\s+/g, " ").trim();
		if (s.length <= max) return s;
		let cut = s.slice(0, max);
		let dot = cut.lastIndexOf(". ");
		return dot > max * 0.5 ? cut.slice(0, dot + 1) : cut.trim() + "…";
	},

	// Variantes « structurées » : renvoient { marker, entry } au lieu d'une
	// chaîne. Les fonctions historiques ci-dessous s'appuient dessus, afin que
	// l'index bibliographique et le prompt partagent exactement la même
	// résolution.
	resolveNumericRefs(bib, numbers) {
		return this.resolveNumericRefsStructured(bib, numbers)
			.map(r => r.marker + " " + r.entry);
	},

	resolveAuthorYearRefs(bib, pairs) {
		return this.resolveAuthorYearRefsStructured(bib, pairs)
			.map(r => r.marker + " → " + r.entry);
	},

	// Entrées numérotées : « [12] Auteur… » ou « 12. Auteur… »
	resolveNumericRefsStructured(bib, numbers) {
		if (!bib || !numbers.length) return [];
		let markers = [], m;
		let re = /(?:^|[\s\n])(?:\[(\d{1,3})\]|(\d{1,3})\.(?=\s))/g;
		while ((m = re.exec(bib)) !== null) {
			markers.push({ n: parseInt(m[1] || m[2], 10), start: m.index + m[0].length, mStart: m.index });
		}
		if (!markers.length) return [];

		let out = [], wanted = new Set(numbers);
		for (let i = 0; i < markers.length; i++) {
			if (!wanted.has(markers[i].n)) continue;
			let end = (i + 1 < markers.length)
				? markers[i + 1].mStart
				: Math.min(bib.length, markers[i].start + 600);
			let body = this._trimEntry(
				this._cutAtNextEntry(bib.slice(markers[i].start, end)));
			if (body.length > 15) {
				out.push({ marker: "[" + markers[i].n + "]", entry: body });
				wanted.delete(markers[i].n);
			}
		}
		return out;
	},

	// Entrées auteur-année : fenêtre autour du nom suivi de l'année.
	resolveAuthorYearRefsStructured(bib, pairs) {
		if (!bib || !pairs.length) return [];
		let out = [];
		for (let { author, year } of pairs) {
			// Nom de famille = premier mot (« Moulin et al. » → « Moulin »).
			let surname = author.split(/\s+/)[0].replace(/[^\p{L}'’-]/gu, "");
			if (surname.length < 2) continue;
			let esc = surname.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
			let re = new RegExp("\\b" + esc + "\\b", "giu");
			let m, found = null;
			while ((m = re.exec(bib)) !== null) {
				let win = bib.slice(m.index, m.index + 700);
				if (win.includes(year)) { found = win; break; }
			}
			if (found) {
				// Fin d'entrée = début de l'entrée suivante, avec ou sans retour à
				// la ligne. Ne PAS couper au premier point : il tombe juste après
				// « (1999). » et amputerait le titre et la revue.
				let body = this._trimEntry(this._cutAtNextEntry(found));
				if (body.length > 15) {
					out.push({ marker: "(" + author + ", " + year + ")", entry: body });
				}
			}
		}
		return out;
	},

	// ---- Voie déterministe : les liens internes du PDF ----
	//
	// C'est le mécanisme qui produit le popup au survol dans le lecteur Zotero :
	// l'appel de citation est une annotation /Link du PDF dont la destination
	// pointe sur l'entrée bibliographique. On suit ce lien plutôt que de deviner.
	// Nécessite que le PDF soit ouvert dans un onglet (pdf.js y est chargé) ;
	// sinon on retombe sur l'analyse du texte.

	// Lecteur ouvert pour cette pièce jointe, ou null.
	findReaderFor(attachmentID) {
		try {
			let readers = Zotero.Reader && Zotero.Reader._readers;
			if (!readers) return null;
			return readers.find(r => r && r.itemID === attachmentID) || null;
		}
		catch (e) {
			return null;
		}
	},

	// Objet de pdf.js sans vue Xray : celle-ci masque ses méthodes JS
	// (getPage, getTextContent…) au code du plugin. Chaque résultat attendu
	// d'une promesse de pdf.js repasse par ici.
	_waive(o) {
		try { return (o && o.wrappedJSObject) || o; }
		catch (e) { return o; }
	},

	// Document pdf.js du lecteur (traverse l'iframe du visualiseur).
	getPDFDocument(reader) {
		try {
			let win = reader && reader._internalReader
				&& reader._internalReader._primaryView
				&& reader._internalReader._primaryView._iframeWindow;
			if (!win) return null;
			let app = win.PDFViewerApplication
				|| (win.wrappedJSObject && win.wrappedJSObject.PDFViewerApplication);
			return (app && this._waive(app.pdfDocument)) || null;
		}
		catch (e) {
			log("getPDFDocument: " + e);
			return null;
		}
	},

	// Deux rectangles PDF se recouvrent-ils ? (marge pour les exposants)
	_rectsOverlap(a, b, pad = 2) {
		let ax1 = Math.min(a[0], a[2]) - pad, ax2 = Math.max(a[0], a[2]) + pad;
		let ay1 = Math.min(a[1], a[3]) - pad, ay2 = Math.max(a[1], a[3]) + pad;
		let bx1 = Math.min(b[0], b[2]), bx2 = Math.max(b[0], b[2]);
		let by1 = Math.min(b[1], b[3]), by2 = Math.max(b[1], b[3]);
		return ax1 <= bx2 && bx1 <= ax2 && ay1 <= by2 && by1 <= ay2;
	},

	// Résout la destination d'un lien en { pageIndex, y }.
	async _resolveDestination(pdfDoc, dest) {
		try {
			let d = dest;
			if (typeof d === "string") d = this._waive(await pdfDoc.getDestination(d));
			if (!Array.isArray(d) || !d.length) return null;
			let pageIndex = await pdfDoc.getPageIndex(d[0]);
			// [ref, {name:'XYZ'}, x, y, zoom] — y absent pour /Fit.
			let y = (typeof d[3] === "number") ? d[3] : null;
			return { pageIndex, y };
		}
		catch (e) {
			log("_resolveDestination: " + e);
			return null;
		}
	},

	// Texte de la page à partir de la position de destination (vers le bas).
	async _textAtDestination(pdfDoc, pageIndex, y, maxChars = 600) {
		try {
			let page = this._waive(await pdfDoc.getPage(pageIndex + 1));
			let content = this._waive(await page.getTextContent());
			let items = (content && content.items) || [];
			let rows = [];
			for (let it of items) {
				let str = it.str;
				if (!str) continue;
				let ty = (it.transform && it.transform.length > 5) ? it.transform[5] : null;
				if (ty === null) continue;
				// En coordonnées PDF l'origine est en bas : l'entrée commence à y
				// et se poursuit vers le bas (y décroissant). Marge vers le haut
				// pour rattraper une destination pointant la ligne au-dessus.
				if (y !== null && ty > y + 12) continue;
				rows.push({ y: ty, str, eol: it.hasEOL });
			}
			rows.sort((a, b) => b.y - a.y);
			// Début d'une entrée bibliographique : « [12] », « 12. » ou « Nom, P. ».
			let entryStart = /^(\[\d{1,3}\]|\d{1,3}\.\s|\p{Lu}[\p{L}'’-]+,\s+\p{Lu}\.)/u;
			let out = "";
			for (let r of rows) {
				// S'arrêter au début de l'entrée SUIVANTE, sinon on colle deux
				// références bout à bout et l'IA attribue la mauvaise source.
				if (out.length > 30 && entryStart.test(r.str.trim())) break;
				out += r.str + (r.eol ? "\n" : " ");
				if (out.length >= maxChars) break;
			}
			return out.trim();
		}
		catch (e) {
			log("_textAtDestination: " + e);
			return "";
		}
	},

	// Texte contenu dans une zone encadrée (image, tableau), ligne par ligne.
	// Lu dans pdf.js : le PDF doit être ouvert dans le lecteur, ce qui est le
	// cas quand on vient de tracer la zone. Sinon, ou pour une image sans
	// texte, chaîne vide.
	async areaText(item, maxChars = 6000) {
		try {
			let pos = JSON.parse(item.annotationPosition || "{}");
			let rects = (pos.rects || []).filter(r => Array.isArray(r) && r.length >= 4);
			if (!rects.length || typeof pos.pageIndex !== "number") return "";
			let reader = this.findReaderFor(item.parentID);
			let pdfDoc = this.getPDFDocument(reader);
			if (!pdfDoc) return "";
			let page = this._waive(await pdfDoc.getPage(pos.pageIndex + 1));
			let content = this._waive(await page.getTextContent());
			let items = (content && content.items) || [];
			let inside = (x, y) => rects.some(r => x >= Math.min(r[0], r[2]) && x <= Math.max(r[0], r[2])
				&& y >= Math.min(r[1], r[3]) && y <= Math.max(r[1], r[3]));
			let parts = [];
			for (let it of items) {
				let str = it.str;
				let t = it.transform;
				if (!str || !str.trim() || !t || t.length < 6) continue;
				let h = Math.abs(it.height || t[3] || 0) || 8;
				let x = t[4] + (it.width || 0) / 2, y = t[5] + h / 2;
				if (!inside(x, y)) continue;
				parts.push({ x: t[4], y: t[5], h, str });
			}
			// Lignes : même ordonnée à une demi-hauteur près, de haut en bas.
			parts.sort((a, b) => b.y - a.y || a.x - b.x);
			let lines = [];
			for (let p of parts) {
				let line = lines[lines.length - 1];
				if (line && Math.abs(line.y - p.y) <= Math.max(line.h, p.h) / 2) line.items.push(p);
				else lines.push({ y: p.y, h: p.h, items: [p] });
			}
			let out = lines.map(l => l.items.sort((a, b) => a.x - b.x).map(p => p.str.trim()).join(" "))
				.join("\n");
			return out.length > maxChars ? out.slice(0, maxChars) + "…" : out;
		}
		catch (e) {
			log("areaText: " + e);
			return "";
		}
	},

	// Suit les liens internes chevauchant le surlignage. Renvoie [] si le PDF
	// n'est pas ouvert ou ne contient pas de liens exploitables.
	async getLinkedReferences(item) {
		try {
			let att = item.parentItem;
			if (!att) return [];
			let reader = this.findReaderFor(att.id);
			if (!reader) return [];
			let pdfDoc = this.getPDFDocument(reader);
			if (!pdfDoc) return [];

			let pos = item.annotationPosition;
			if (typeof pos === "string") pos = JSON.parse(pos);
			if (!pos || typeof pos.pageIndex !== "number" || !Array.isArray(pos.rects)) return [];

			let page = this._waive(await pdfDoc.getPage(pos.pageIndex + 1));
			let annots = this._waive(await page.getAnnotations());
			if (!annots || !annots.length) return [];

			let max = parseInt(getPref("maxRefs", 8), 10) || 8;
			let out = [], seen = new Set();
			for (let a of annots) {
				if (out.length >= max) break;
				// Uniquement les liens internes (une destination, pas une URL).
				let isLink = a && (a.subtype === "Link" || a.subtype === "link");
				let dest = a && (a.dest || (a.action && a.action.dest));
				if (!isLink || !dest || a.url) continue;
				if (!Array.isArray(a.rect)) continue;
				if (!pos.rects.some(r => this._rectsOverlap(a.rect, r))) continue;

				let target = await this._resolveDestination(pdfDoc, dest);
				if (!target) continue;
				let key = target.pageIndex + ":" + (target.y === null ? "?" : Math.round(target.y));
				if (seen.has(key)) continue;
				seen.add(key);

				let txt = await this._textAtDestination(pdfDoc, target.pageIndex, target.y);
				txt = this._trimEntry(this._cutAtNextEntry(txt));
				if (txt.length > 15) out.push(txt);
			}
			if (out.length) log("Références résolues par lien PDF : " + out.length);
			return out;
		}
		catch (e) {
			log("getLinkedReferences: " + e);
			return [];
		}
	},

	// ---- Voie EPUB : les appels de note de bas de page ----
	//
	// Dans un livre au format EPUB, la source est souvent renvoyée en note : le
	// passage porte un numéro en exposant (« bref9. ») qui est un lien interne
	// vers la note, laquelle donne l'auteur, l'ouvrage, l'année et la page. On
	// lit l'EPUB lui-même (une archive zip), on retrouve le passage dans son
	// chapitre, on relève les liens d'appel de note qu'il contient et on
	// rapporte le texte de chaque note. Aucun lecteur ouvert n'est nécessaire,
	// le traitement en lot depuis la bibliothèque en profite donc aussi.

	_epubCache: new Map(),

	isEPUBAttachment(att) {
		try {
			return !!att && typeof att.isAttachment === "function" && att.isAttachment()
				&& att.attachmentContentType === "application/epub+zip";
		}
		catch (e) {
			return false;
		}
	},

	_domParser() {
		if (typeof DOMParser !== "undefined") return new DOMParser();
		let win = Zotero.getMainWindow && Zotero.getMainWindow();
		if (win && win.DOMParser) return new win.DOMParser();
		throw new Error("DOMParser indisponible");
	},

	// Lit une entrée de l'archive. Le fichier est rouvert à chaque lecture puis
	// refermé : Zotero ne doit pas trouver le livre verrouillé s'il le déplace
	// ou le synchronise.
	async _readZipEntry(path, entry) {
		let zr = Components.classes["@mozilla.org/libjar/zip-reader;1"]
			.createInstance(Components.interfaces.nsIZipReader);
		zr.open(Zotero.File.pathToFile(path));
		try {
			if (!zr.hasEntry(entry)) return null;
			let stream = zr.getInputStream(entry);
			try {
				return await Zotero.File.getContentsAsync(stream, "utf-8");
			}
			finally {
				stream.close();
			}
		}
		finally {
			zr.close();
		}
	},

	// Chemin d'une entrée relatif à une autre (« ../Text/notes.html#n4 »).
	_joinPath(base, rel) {
		rel = String(rel || "").split("#")[0].split("?")[0];
		if (!rel) return base;
		let parts = rel.startsWith("/") ? [] : String(base).split("/").slice(0, -1);
		for (let seg of rel.split("/")) {
			if (!seg || seg === ".") continue;
			if (seg === "..") parts.pop();
			else parts.push(seg);
		}
		let out = parts.join("/");
		try { out = decodeURIComponent(out); }
		catch (e) { /* chemin déjà décodé */ }
		return out;
	},

	_parseMarkup(str, type) {
		let parser = this._domParser();
		let doc = parser.parseFromString(str, type || "application/xhtml+xml");
		// Certains EPUB servent du HTML mal formé : l'analyseur XML le refuse,
		// l'analyseur HTML le lit.
		let broken = !doc || !doc.documentElement
			|| doc.documentElement.localName === "parsererror"
			|| doc.getElementsByTagName("parsererror").length > 0;
		if (broken && type !== "text/xml") doc = parser.parseFromString(str, "text/html");
		return doc;
	},

	// Livre ouvert : chapitres dans l'ordre de lecture (spine) et documents
	// déjà analysés. Gardé dix minutes : une séance de lecture surligne
	// plusieurs passages du même livre.
	async _openEPUB(att) {
		let path = await att.getFilePathAsync();
		if (!path) return null;
		let book = this._epubCache.get(att.id);
		if (book && book.path === path && Date.now() - book.at < 10 * 60000) return book;

		book = { path, at: Date.now(), spine: [], docs: new Map() };
		let container = await this._readZipEntry(path, "META-INF/container.xml");
		if (!container) return null;
		let cdoc = this._parseMarkup(container, "text/xml");
		let rootFile = cdoc.getElementsByTagNameNS("*", "rootfile")[0];
		let opfPath = rootFile && rootFile.getAttribute("full-path");
		if (!opfPath) return null;
		let opf = await this._readZipEntry(path, opfPath);
		if (!opf) return null;
		let odoc = this._parseMarkup(opf, "text/xml");

		let idToHref = new Map();
		for (let it of odoc.getElementsByTagNameNS("*", "item")) {
			let id = it.getAttribute("id"), href = it.getAttribute("href");
			if (id && href) idToHref.set(id, this._joinPath(opfPath, href));
		}
		// On garde la place des entrées introuvables : l'index du chapitre dans
		// la CFI de l'annotation compte TOUTES les entrées du spine.
		for (let ref of odoc.getElementsByTagNameNS("*", "itemref")) {
			book.spine.push(idToHref.get(ref.getAttribute("idref")) || null);
		}

		if (this._epubCache.size > 2) {
			this._epubCache.delete(this._epubCache.keys().next().value);
		}
		this._epubCache.set(att.id, book);
		return book;
	},

	async _epubDoc(book, entry) {
		if (!entry) return null;
		if (book.docs.has(entry)) return book.docs.get(entry);
		let str = await this._readZipEntry(book.path, entry);
		let doc = str ? this._parseMarkup(str) : null;
		book.docs.set(entry, doc);
		return doc;
	},

	// Le surlignage d'un EPUB ne garde que le texte et une CFI. On repère le
	// texte en ignorant les blancs, qui diffèrent entre le fichier et ce que
	// le lecteur a enregistré.
	_squeeze(s) {
		return String(s || "").replace(/[\s\u00ad\u200b-\u200d\u2060\ufeff]+/g, "");
	},

	// Texte compact du document et, pour chaque nœud texte, sa position de
	// départ dans ce texte.
	_textIndex(doc) {
		let flat = "", starts = new Map();
		let walk = (node) => {
			for (let c = node.firstChild; c; c = c.nextSibling) {
				if (c.nodeType === 3) {
					starts.set(c, flat.length);
					flat += this._squeeze(c.nodeValue);
				}
				else if (c.nodeType === 1) {
					let n = String(c.localName || "").toLowerCase();
					if (n === "script" || n === "style" || n === "head") continue;
					walk(c);
				}
			}
		};
		walk(doc.body || doc.documentElement);
		return { flat, starts };
	},

	_findPassage(index, text) {
		let needle = this._squeeze(text);
		if (needle.length < 8) return null;
		let at = index.flat.indexOf(needle);
		if (at >= 0) return { start: at, end: at + needle.length };
		// Repli : le début et la fin du passage, si son milieu diffère un peu
		// (guillemets ou ligatures normalisés par le lecteur).
		let k = Math.min(60, Math.floor(needle.length / 3));
		let head = needle.slice(0, k), tail = needle.slice(-k);
		let s = index.flat.indexOf(head);
		while (s >= 0) {
			let e = index.flat.indexOf(tail, s + k);
			if (e >= 0 && e - s <= needle.length * 1.5 + 50) return { start: s, end: e + k };
			s = index.flat.indexOf(head, s + 1);
		}
		return null;
	},

	// Texte d'un appel de note : chiffre, chiffre romain, lettre ou symbole,
	// éventuellement entre crochets.
	_NOTE_MARK: /^[[(]?\s*(\d{1,4}|[ivxlc]{1,6}|[a-z]|[*\u2020\u2021\u00a7\u00b6]{1,3})\s*[\])]?\.?$/i,

	_semanticType(el) {
		let t = "";
		try { t += " " + (el.getAttributeNS("http://www.idpf.org/2007/ops", "type") || ""); }
		catch (e) { /* attribut absent */ }
		t += " " + (el.getAttribute("epub:type") || "") + " " + (el.getAttribute("role") || "");
		return t.toLowerCase();
	},

	_firstText(el) {
		for (let c = el.firstChild; c; c = c.nextSibling) {
			if (c.nodeType === 3 && this._squeeze(c.nodeValue)) return c;
			if (c.nodeType === 1) {
				let t = this._firstText(c);
				if (t) return t;
			}
		}
		return null;
	},

	// Liens d'appel de note situés dans le passage, ou accolés juste après
	// lui : on arrête souvent la sélection sur le mot ou le point, et le
	// numéro qui suit appartient bien au passage.
	_noteCallsIn(doc, index, span) {
		let out = [];
		for (let a of doc.getElementsByTagNameNS("*", "a")) {
			let href = a.getAttribute("href")
				|| a.getAttributeNS("http://www.w3.org/1999/xlink", "href") || "";
			if (!href.includes("#") || /^[a-z][a-z0-9+.-]*:/i.test(href)) continue;
			let label = String(a.textContent || "").replace(/\s+/g, " ").trim();
			let semantic = /noteref/.test(this._semanticType(a));
			if (!semantic && !this._NOTE_MARK.test(label)) continue;
			let first = this._firstText(a);
			if (!first || !index.starts.has(first)) continue;
			let pos = index.starts.get(first);
			let inside = pos >= span.start && pos < span.end;
			if (!inside && pos >= span.end && pos - span.end <= 3) {
				inside = /^[.,;:!?\u00bb\u201d\u2019"')\]]*$/.test(index.flat.slice(span.end, pos));
			}
			if (!inside) continue;
			label = label.replace(/^[[(]\s*/, "").replace(/\s*[\])]?\.?$/, "") || label;
			out.push({ a, href, label });
		}
		return out;
	},

	async _noteTarget(book, entry, href) {
		let hash = href.indexOf("#");
		let file = href.slice(0, hash), frag = href.slice(hash + 1);
		try { frag = decodeURIComponent(frag); }
		catch (e) { /* identifiant brut */ }
		if (!frag) return null;
		let tEntry = file ? this._joinPath(entry, file) : entry;
		let tdoc = await this._epubDoc(book, tEntry);
		if (!tdoc) return null;
		let el = tdoc.getElementById(frag);
		if (!el) {
			for (let n of tdoc.getElementsByTagNameNS("*", "*")) {
				if (n.getAttribute("id") === frag || n.getAttribute("name") === frag) { el = n; break; }
			}
		}
		return el ? { doc: tdoc, el, entry: tEntry } : null;
	},

	_BLOCK: /^(p|div|li|aside|section|article|dd|dt|td|blockquote|footer|note)$/,

	// Bloc qui porte la note : la cible du lien est souvent une ancre vide
	// (« <a id="n4"/> ») posée au début du paragraphe de la note.
	_noteBlock(el) {
		let b = el;
		while (b && b.nodeType === 1 && !this._BLOCK.test(String(b.localName || "").toLowerCase())) {
			b = b.parentNode;
		}
		if (!b || b.nodeType !== 1) return null;
		// Un bloc qui ne contient que le numéro (« <div class="numero">1.</div> »)
		// n'est pas la note entière : on remonte d'un cran.
		let p = b.parentNode;
		if (this._squeeze(b.textContent).length < 6 && p && p.nodeType === 1
			&& this._BLOCK.test(String(p.localName || "").toLowerCase())) {
			b = p;
		}
		return b;
	},

	_escRe(s) {
		return String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	},

	// Texte de la note, sans son numéro de tête.
	_noteText(block, label) {
		let s = String(block.textContent || "").replace(/\s+/g, " ").trim();
		if (label) {
			s = s.replace(new RegExp("^[[(]?\\s*" + this._escRe(label)
				+ "\\s*[\\])]?\\s*[.:)\\-\\u2013\\u2014]?\\s*", "i"), "");
		}
		return s;
	},

	// La cible est-elle bien une note, et pas une page de l'index ni un renvoi
	// interne ? Balisage sémantique d'abord, nom de la cible ensuite, et à
	// défaut une note qui commence par le même numéro que l'appel.
	_looksLikeNote(call, el, block) {
		if (/noteref/.test(this._semanticType(call.a))) return true;
		for (let n = el, i = 0; n && n.nodeType === 1 && i < 4; n = n.parentNode, i++) {
			if (/footnote|endnote|rearnote|\bnote\b/.test(this._semanticType(n))) return true;
			if (String(n.localName || "").toLowerCase() === "aside") return true;
			let names = (n.getAttribute("id") || "") + " " + (n.getAttribute("class") || "");
			if (/(^|[^a-z])(fn|ftn|notes?|nbp|ntb|ntf|endnotes?|footnotes?)([^a-z]|$)/i.test(names)) {
				return true;
			}
		}
		let head = String(block.textContent || "").replace(/\s+/g, " ").trim().slice(0, 16);
		return new RegExp("^[[(]?\\s*" + this._escRe(call.label) + "(?![0-9])", "i").test(head);
	},

	_IBID: /^(ibid|ibidem|idem|id)\b\.?/i,
	_OPCIT: /\b(op|art|loc)\.?\s*cit\b/i,

	// Notes qui précèdent celle-ci, de la plus proche à la plus lointaine.
	_previousNotes(block, max) {
		let out = [];
		for (let n = block.previousElementSibling; n && out.length < max; n = n.previousElementSibling) {
			let ln = String(n.localName || "").toLowerCase();
			if (/^h[1-6]$/.test(ln) || ln === "hr") break;
			if (this._squeeze(n.textContent).length > 6) out.push(n);
		}
		return out;
	},

	_leadingNumber(block) {
		let m = String(block.textContent || "").trim().match(/^[[(]?\s*(\d{1,4})/);
		return m ? m[1] : "";
	},

	// « Ibid. » et « op. cit. » ne nomment pas la source : on va la chercher
	// dans une note antérieure. Ibid. renvoie à la note qui précède (en
	// remontant une chaîne d'ibid.), op. cit. à la dernière note qui cite le
	// même auteur avec une année.
	_earlierSource(block, noteText) {
		let ibid = this._IBID.test(noteText);
		let opcit = !ibid && this._OPCIT.test(noteText);
		if (!ibid && !opcit) return null;

		if (ibid) {
			for (let prev of this._previousNotes(block, 4)) {
				let t = this._noteText(prev, this._leadingNumber(prev));
				if (!this._IBID.test(t)) return { block: prev, text: t };
			}
			return null;
		}

		// Auteurs possibles : les mots à majuscule de la citation qui précède
		// « op. cit. », hors formules d'introduction (« Cité in Duckworth A. »).
		let cut = noteText.search(this._OPCIT);
		let segment = noteText.slice(0, cut).split(";").pop();
		let names = (segment.match(/\p{Lu}[\p{L}'\u2019-]{2,}/gu) || [])
			.filter(w => !/^(cit[ée]e?s?|voir|cf|in|dans|chez|selon|see|quoted|cited|ibid|idem|trad|ed|op)$/i.test(w));
		if (!names.length) return null;
		let doc = block.ownerDocument;
		let cls = block.getAttribute("class");
		let candidates = Array.from(doc.getElementsByTagNameNS("*", block.localName))
			.filter(n => n.getAttribute("class") === cls);
		let i = candidates.indexOf(block);
		for (let surname of names) {
			for (let j = i - 1, seen = 0; j >= 0 && seen < 300; j--, seen++) {
				let t = this._noteText(candidates[j], this._leadingNumber(candidates[j]));
				if (t.includes(surname) && /\b(1[5-9]|20)\d{2}\b/.test(t) && !this._OPCIT.test(t)) {
					return { block: candidates[j], text: t };
				}
			}
		}
		return null;
	},

	// Une note cite-t-elle un ouvrage ? Une référence porte une année de
	// parution, ou commence par un auteur sous sa forme bibliographique
	// (« Rosenfeld M. J., … », « D. Riesman, … », éventuellement après
	// « Cité in » ou « Voir »). Une remarque, une précision du traducteur ou
	// un renvoi interne (« cf. infra ») n'a ni l'un ni l'autre.
	_citesWork(note) {
		let s = String(note || "").trim();
		if (/^(n\.\s?d\.\s?[teé]\.?|note d[eu'\u2019]|en (fran[cç]ais|anglais|allemand|italien|espagnol|latin|grec)\b)/i.test(s)) {
			return false;
		}
		if (/(^|[^\d])(1[5-9]\d{2}|20\d{2})(?!\d)/.test(s)) return true;
		let lead = s.replace(/^(cit[ée]e?s?\s+(in|par|dans|chez)|voir( aussi)?|see( also)?|cf\.?)\s+/i, "");
		return /^(\p{Lu}[\p{L}'\u2019-]{2,},?\s+(\p{Lu}\.\s*-?){1,3}[,\s]|(\p{Lu}\.\s*-?){1,3}\s*\p{Lu}[\p{L}'\u2019-]{2,}\s*[,(])/u.test(lead);
	},

	// Notes appelées dans un passage surligné d'un EPUB : [{ marker, entry }].
	async getEPUBFootnoteReferences(item, text) {
		try {
			let att = item.parentItem;
			if (!this.isEPUBAttachment(att)) return [];
			let book = await this._openEPUB(att);
			if (!book || !book.spine.length) return [];

			// Chapitre visé par la CFI (« epubcfi(/6/18!… » = 9e entrée du spine),
			// puis tous les autres si le passage n'y est pas.
			let pos = item.annotationPosition;
			if (typeof pos === "string") pos = JSON.parse(pos);
			let m = String((pos && pos.value) || "").match(/^epubcfi\(\/6\/(\d+)/);
			let first = m ? parseInt(m[1], 10) / 2 - 1 : -1;
			let order = book.spine.filter(Boolean);
			if (first >= 0 && book.spine[first]) {
				order = [book.spine[first]].concat(order.filter(e => e !== book.spine[first]));
			}

			let doc = null, entry = null, index = null, span = null;
			for (let e of order) {
				let d = await this._epubDoc(book, e);
				if (!d) continue;
				let ix = this._textIndex(d);
				let sp = this._findPassage(ix, text);
				if (sp) { doc = d; entry = e; index = ix; span = sp; break; }
			}
			if (!doc) {
				log("EPUB : passage introuvable dans le livre, notes ignorées");
				return [];
			}

			let max = parseInt(getPref("maxRefs", 8), 10) || 8;
			let out = [], seen = new Set();
			for (let call of this._noteCallsIn(doc, index, span)) {
				if (out.length >= max) break;
				let target = await this._noteTarget(book, entry, call.href);
				if (!target) continue;
				let block = this._noteBlock(target.el);
				if (!block || !this._looksLikeNote(call, target.el, block)) continue;
				let key = target.entry + "#" + call.href.split("#")[1];
				if (seen.has(key)) continue;
				seen.add(key);

				let note = this._noteText(block, call.label);
				if (note.length < 3) continue;
				let earlier = this._earlierSource(block, note);

				// Beaucoup de livres mêlent dans leurs notes les références et les
				// remarques de l'auteur (« Je reviendrai plus loin sur cette
				// question. Cf. infra… »). Une remarque ne cite aucun ouvrage :
				// transmise, elle poussait le modèle à citer le livre lu lui-même.
				// Sans année ni note antérieure qui nomme la source, on l'écarte.
				if (!earlier && !this._citesWork(note)) {
					log("EPUB : note " + call.label + " sans ouvrage cité (remarque), écartée");
					continue;
				}
				out.push({ marker: "[note " + call.label + "]", entry: this._trimEntry(note, 600) });

				if (earlier && out.length < max) {
					let n = this._leadingNumber(earlier.block);
					out.push({
						marker: "[note " + (n || "?") + ", the source note " + call.label + " refers to]",
						entry: this._trimEntry(earlier.text, 600)
					});
				}
			}
			if (out.length) log("EPUB : notes résolues par lien : " + out.length);
			return out;
		}
		catch (e) {
			log("getEPUBFootnoteReferences: " + e);
			return [];
		}
	},

	// Socle commun : liens internes du PDF d'abord (déterministe, même principe
	// que le popup de Zotero), analyse du texte en repli.
	// Renvoie [{ marker, entry }] — le prompt et l'index partagent ce résultat.
	async collectReferencesStructured(item, text) {
		if (!getPref("resolveCitations", true)) return [];
		try {
			let max = parseInt(getPref("maxRefs", 8), 10) || 8;

			// EPUB : la source passe le plus souvent par une note de bas de
			// page, dont l'appel est un simple numéro en exposant que la
			// détection textuelle ci-dessous ne reconnaît pas.
			if (this.isEPUBAttachment(item.parentItem)) {
				let notes = await this.getEPUBFootnoteReferences(item, text);
				if (notes.length) return notes.slice(0, max);
			}

			let markers = this.detectCitationMarkers(text);

			// Aucun appel de citation dans le passage : il n'y a rien à résoudre.
			// Ce contrôle purement textuel est immédiat, alors que la suite ouvre
			// le PDF et parcourt ses liens — plusieurs secondes sur un gros
			// document. La grande majorité des passages ne cite personne.
			if (!markers.numbers.length && !markers.authorYears.length) {
				log("aucun appel de citation dans le passage : références ignorées");
				return [];
			}

			// 1. Voie sûre : suivre les liens du PDF.
			let linked = await this.getLinkedReferences(item);
			if (linked.length) {
				// Si le nombre d'appels numériques correspond exactement, les
				// apparier dans l'ordre pour conserver « [1] », « [2] ».
				let nums = markers.numbers;
				let pair = (nums.length === linked.length);
				return linked.slice(0, max).map((entry, i) => ({
					marker: pair ? "[" + nums[i] + "]" : "",
					entry
				}));
			}

			// 2. Repli : chercher les appels détectés dans la bibliographie.
			let fullText = await this.getAttachmentFullText(item);
			if (!fullText) return [];
			let bib = this.findBibliographySection(fullText);
			if (!bib) return [];

			return this.resolveNumericRefsStructured(bib, markers.numbers)
				.concat(this.resolveAuthorYearRefsStructured(bib, markers.authorYears))
				.slice(0, max);
		}
		catch (e) {
			log("collectReferencesStructured: " + e);
			return [];
		}
	},

	// Version texte, transmise à l'IA via {{references}}.
	async getReferences(item, text) {
		let refs = await this.collectReferencesStructured(item, text);
		return refs.map(r => r.marker ? r.marker + " " + r.entry : r.entry).join("\n");
	},

	// Bloc de contexte lisible, transmis à l'IA en mode standard.
	formatContextBlock(vars) {
		let lines = [];
		if (vars.title) lines.push("Title: " + vars.title);
		if (vars.authors) lines.push("Authors: " + vars.authors);
		if (vars.year) lines.push("Year: " + vars.year);
		if (vars.publication) lines.push("Publication: " + vars.publication);
		// Libellé explicite : présentée seule, cette page était recopiée par le
		// modèle comme page citée dans le champ référence.
		if (vars.page) {
			lines.push("Passage page: " + vars.page + " (where the passage sits in the"
				+ " document being read; never a cited page, never use it in a reference)");
		}
		if (vars.abstract) lines.push("Document abstract: " + vars.abstract);
		let block = lines.length ? "Document context:\n" + lines.join("\n") : "";
		if (vars.references) {
			// Notes de bas de page (EPUB) : l'appel est un numéro collé au texte,
			// que le modèle ne reconnaîtrait pas seul comme une citation.
			let header = /^\[note /m.test(vars.references)
				? "Works cited in the passage, through footnotes. A footnote call is a"
					+ " number glued to a word or punctuation mark of the passage"
					+ " (\"bref9.\" calls [note 9]); each note below is the one the passage"
					+ " calls, quoted as printed. Take the cited author, year and page"
					+ " from the note. A note may be a mere remark by the author or a"
					+ " cross-reference to another part of the book (\"cf. infra\","
					+ " \"see chapter 3\"): it cites no work, so it gives no reference."
					+ " Never cite the document being read itself as a source:\n"
				: "Works cited in the passage (resolved from this article's reference list):\n";
			block += (block ? "\n\n" : "") + header + vars.references;
		}
		return block;
	},

	// Remplace {{variable}} par sa valeur (chaîne vide si inconnue).
	substitute(tpl, vars) {
		return String(tpl).replace(/\{\{\s*(\w+)\s*\}\}/g, (m, key) =>
			(Object.prototype.hasOwnProperty.call(vars, key) && vars[key] != null)
				? String(vars[key]) : "");
	},

	// Construit le prompt à envoyer : { system, user }.
	// - Mode avancé (le prompt contient {{text}} ou {{comment}}) : tout est mis
	//   dans le message utilisateur, l'utilisateur contrôle la structure.
	// - Mode standard : le prompt sert d'instructions (system), le passage (et
	//   le contexte du document si activé) est ajouté comme message utilisateur.
	// Variables disponibles dans le prompt ET dans le gabarit de sortie.
	buildVars({ text, ctx, comment, fields }) {
		let vars = {
			text: text || "",
			comment: comment || "",
			title: (ctx && ctx.title) || "",
			authors: (ctx && ctx.authors) || "",
			year: (ctx && ctx.year) || "",
			abstract: (ctx && ctx.abstract) || "",
			publication: (ctx && ctx.publication) || "",
			page: (ctx && ctx.page) || "",
			references: (ctx && ctx.references) || "",
			maxWords: parseInt(getPref("maxWords", 80), 10) || 80,
			language: String(getPref("language", "français")).trim() || "français"
		};
		// Champs saisis à la main : n'écrasent jamais une variable intégrée.
		if (fields) {
			for (let k of Object.keys(fields)) {
				if (!this.RESERVED_VARS.includes(k)) vars[k] = fields[k];
			}
		}
		return vars;
	},

	buildPrompt({ text, ctx, color, comment, fields, promptOverride }) {
		let tpl = promptOverride || this.getPromptForColor(color);
		let vars = this.buildVars({ text, ctx, comment, fields });

		let selfContained = /\{\{\s*(text|comment)\s*\}\}/.test(tpl);
		if (selfContained) {
			return { system: "", user: this.substitute(tpl, vars) };
		}

		let parts = [];
		if (getPref("sendContext", true)) {
			let block = this.formatContextBlock(vars);
			if (block) parts.push(block);
		}
		if (comment && String(comment).trim()) {
			parts.push("Existing note:\n\"\"\"\n" + comment + "\n\"\"\"");
		}
		let passage = (this.isImageKey(color)
			? "Text found inside the selected area of the page (figure, table or excerpt; layout lost):"
			: "Highlighted passage:") + "\n\"\"\"\n" + text + "\n\"\"\"";
		parts.push(passage);

		// Version allégée, pour un modèle à petite fenêtre (Apple) : le passage
		// et ses références, sans résumé ni note existante.
		let compact = [];
		if (vars.references) {
			compact.push("Works cited in the passage:\n" + String(vars.references).slice(0, 2500));
		}
		compact.push(passage);

		return { system: this.substitute(tpl, vars), user: parts.join("\n\n"),
			compact: compact.join("\n\n") };
	},

	// Consigne ajoutée au prompt de la couleur pour que la réponse épouse
	// EXACTEMENT les champs déclarés : le modèle ne rédige pas un commentaire
	// libre, il renseigne les champs restés vides, un par ligne. C'est ce qui
	// rend le prompt dépendant des champs définis plus haut.
	buildFieldInstruction(toFill, schema, values) {
		let lines = [
			"",
			"Fill in the fields listed below, and nothing else. Answer with one"
				+ " line per field, in the form `name: value`, using exactly these"
				+ " names. No preamble, no bullet points, no extra field.",
			""
		];
		for (let f of toFill) {
			let d = "- " + f.name + " (" + f.label + ")";
			if (f.type === "select" && f.options.length) {
				d += " — choose exactly one of: " + f.options.join(", ");
			}
			else if (f.type === "check") d += " — answer true or false";
			else if (f.type === "textarea") d += " — may span several lines";
			lines.push(d);
		}
		// Ce que l'utilisateur a déjà écrit sert de contexte, jamais de cible :
		// sa saisie ne doit pas être réécrite.
		let given = schema.filter(f => !toFill.includes(f)
			&& String((values && values[f.name]) || "").trim());
		if (given.length) {
			lines.push("", "The user already filled in these fields. Do not repeat"
				+ " them and do not rewrite them — use them as context:");
			for (let f of given) {
				lines.push("- " + f.name + " (" + f.label + "): " + values[f.name]);
			}
		}
		return lines.join("\n");
	},

	// Variante JSON de la consigne : mêmes règles, format imposé par le
	// fournisseur plutôt que demandé en toutes lettres.
	buildFieldInstructionJSON(toFill, schema, values) {
		let lines = [
			"",
			"Answer with a single JSON object, and nothing else. One key per field"
				+ " listed below, using exactly these names, with string values"
				+ " (use \"\" for a field you cannot fill).",
			""
		];
		for (let f of toFill) {
			let d = "- " + f.name + " (" + f.label + ")";
			if (f.type === "select" && f.options.length) {
				d += " — one of: " + f.options.join(", ");
			}
			else if (f.type === "check") d += " — \"true\" or \"\"";
			lines.push(d);
		}
		let given = schema.filter(f => !toFill.includes(f)
			&& String((values && values[f.name]) || "").trim());
		if (given.length) {
			lines.push("", "Already filled in by the user. Do not include these keys,"
				+ " do not rewrite them — use them as context:");
			for (let f of given) {
				lines.push("- " + f.name + " (" + f.label + "): " + values[f.name]);
			}
		}
		return lines.join("\n");
	},

	// Relit une réponse JSON. Renvoie null si ce n'en est pas — l'appelant
	// retombe alors sur parseFieldReply, qui n'exige aucun format.
	parseJSONReply(reply, toFill) {
		let raw = String(reply || "").trim();
		// Les modèles enrobent volontiers leur JSON dans un bloc de code.
		let fence = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
		if (fence) raw = fence[1].trim();
		// … ou l'accompagnent d'une phrase : on isole le premier objet complet.
		let first = raw.indexOf("{"), last = raw.lastIndexOf("}");
		if (first === -1 || last <= first) return null;
		raw = raw.slice(first, last + 1);

		let obj;
		try { obj = JSON.parse(raw); }
		catch (e) { return null; }
		if (!obj || typeof obj !== "object" || Array.isArray(obj)) return null;

		let byName = {};
		for (let f of toFill) byName[f.name] = f;
		let out = {}, seen = 0;
		for (let k of Object.keys(obj)) {
			if (!byName[k]) continue;              // clé inventée : ignorée
			let v = obj[k];
			if (v === null || v === undefined) v = "";
			if (typeof v === "boolean") v = v ? "true" : "";
			else if (Array.isArray(v)) {
				v = v.filter(x => x != null).map(x => (x && typeof x === "object")
					? Object.values(x).filter(y => y != null && typeof y !== "object").join(", ")
					: String(x)).filter(Boolean).join(" ; ");
			}
			else if (typeof v === "object") continue;
			// Le JSON n'est pas passé par sanitize : le Markdown y survit.
			v = this.unwrapWholeTag(this.demarkdown(String(v)).trim());
			if (byName[k].type === "check") v = /^(true|yes|oui|1|x)$/i.test(v) ? "true" : "";
			out[k] = v;
			seen++;
		}
		return seen ? out : null;
	},

	// Relit une réponse « nom: valeur ». Tolère les puces, le gras Markdown et
	// les valeurs sur plusieurs lignes (une ligne sans marqueur prolonge le
	// champ courant). Seuls les champs demandés sont retenus.
	parseFieldReply(reply, toFill) {
		let names = toFill.map(f => f.name);
		let byName = {};
		for (let f of toFill) byName[f.name] = f;

		// Le modèle écrit parfois le libellé (« Référence ») ou une variante
		// accentuée, en capitales, ou précédée de « CHAMP » : on ramène tout à
		// une forme nue avant de comparer.
		let bare = x => String(x || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "")
			.toLowerCase().replace(/^\s*(champ|field)\s+/, "").replace(/[^a-z0-9]/g, "");
		let fieldOf = key => {
			let k = bare(key);
			if (!k) return null;
			for (let f of toFill) if (k === bare(f.name) || k === bare(f.label)) return f.name;
			for (let f of toFill) {
				let n = bare(f.name);
				if (n.length >= 4 && (k.startsWith(n) || (k.length >= 4 && n.startsWith(k)))) return f.name;
			}
			return null;
		};

		let out = {}, current = null;
		for (let raw of String(reply || "").split("\n")) {
			// « nom : valeur », ou un intitulé seul sur sa ligne (« CHAMP paraphrase »)
			let m = raw.match(/^\s*(?:[-*#]+\s*)?\**\s*([^:*\n]{1,60}?)\s*\**\s*:\s*(.*)$/)
				|| raw.match(/^\s*(?:[-*#]+\s*)?\**\s*((?:champ|field)\s+[^:*\n]{1,50}?)\s*\**\s*$/i);
			let name = m && fieldOf(m[1]);
			if (name) {
				current = name;
				out[current] = (m[2] || "").trim();
				continue;
			}
			if (current !== null && raw.trim()) {
				out[current] += (out[current] ? "\n" : "") + raw.trim().replace(/^[-*•]\s+/, "");
			}
		}

		// Un seul champ demandé et aucun marqueur reconnu : toute la réponse
		// lui revient, plutôt que de perdre une réponse parfaitement utilisable.
		if (!Object.keys(out).length && names.length === 1) {
			out[names[0]] = String(reply || "").trim();
		}

		for (let k of Object.keys(out)) {
			let v = this.unwrapWholeTag(out[k].trim())
				.replace(/^["«»\s]+|["«»\s]+$/g, "");
			if (byName[k].type === "check") {
				v = /^(true|yes|oui|1|x)$/i.test(v) ? "true" : "";
			}
			out[k] = v;
		}
		return out;
	},

	// Une clé absente ou refusée ne se répare pas en réessayant : inutile de
	// faire attendre trois fois pour la même réponse.
	_worthRetrying(e) {
		// Clé absente ou refusée, modèle inexistant, requête invalide : la
		// réponse sera identique au second essai.
		let st = (e && typeof e.status === "number") ? e.status : 0;
		if ([400, 401, 403, 404].includes(st)) return false;
		// Réponse vide : le modèle n'avait rien à écrire, il redira la même chose.
		if (e && e.empty) return false;
		// Fournisseurs sans statut (CLI, Apple) : il ne reste que le libellé.
		let m = String((e && e.message) || e || "");
		return !/api key|unauthorized|forbidden|not found|introuvable/i.test(m);
	},

	// Les fournisseurs HTTP acceptent response_format, et Apple Intelligence
	// impose les champs eux-mêmes (génération guidée) ; le CLI n'a pas
	// d'équivalent, on y reste sur la lecture « nom: valeur ».
	supportsJSON() {
		let p = this.provider();
		return (p === "openai" || p === "ollama" || p === "apple") && getPref("structuredOutput", true);
	},

	// jsonFields : champs attendus, pour les fournisseurs qui savent imposer
	// la forme de la réponse (Apple).
	async generateComment({ text, ctx, color, comment, fields, promptOverride, json, jsonFields }) {
		let prompt = this.buildPrompt({ text, ctx, color, comment, fields, promptOverride });
		return this.complete(prompt, { json: !!json, jsonFields });
	},

	// Appel générique à un fournisseur, avec reprise. Options :
	//   provider  impose un fournisseur (sinon celui des réglages)
	//   json      demande une sortie structurée (HTTP seulement)
	//   raw       rend le texte tel quel, sans conversion du Markdown : la
	//             discussion fait son propre rendu
	//   timeout   délai en ms (les longs contextes de la discussion en ont besoin)
	//   model     impose un modèle (la discussion peut en employer un autre)
	//   cancel    jeton de makeCancelToken() : le bouton « Stop » de la discussion
	// Le prompt peut porter, outre { system, user }, un `context` (document,
	// sources) et un `history` ([{ role, content }]) : la discussion s'en sert,
	// les annotations non.
	async complete(prompt, opts = {}) {
		let p = this.provider(opts.provider);
		let call = () => {
			if (p === "cli") return this.callCLI(prompt, opts);
			if (p === "apple") return this.callApple(prompt, opts);
			return this.callOpenAI(prompt, Object.assign({}, opts, { provider: p }));
		};

		// Une coupure réseau ou un modèle qui bafouille ne doivent pas coûter
		// l'annotation : on retente avant de renoncer.
		let tries = parseInt(getPref("retries", 1), 10);
		if (isNaN(tries) || tries < 0) tries = 1;
		let last;
		let stopped = () => !!(opts.cancel && opts.cancel.cancelled);
		for (let i = 0; i <= tries; i++) {
			try { return await call(); }
			catch (e) {
				last = e;
				// Arrêt demandé : ni nouvel essai, ni message d'erreur du
				// fournisseur (un process tué n'a rien d'une panne).
				if (stopped()) {
					let err = new Error("Stopped");
					err.cancelled = true;
					throw err;
				}
				if (i === tries || !this._worthRetrying(e)) break;
				log("échec de génération, nouvel essai (" + (i + 1) + "/" + tries + ") : " + e);
			}
		}
		throw last;
	},

	// Jeton d'annulation : cancel() exécute les rappels enregistrés (tuer le
	// process, abandonner la requête HTTP). Un rappel enregistré après coup
	// s'exécute aussitôt.
	makeCancelToken() {
		return {
			cancelled: false,
			hooks: [],
			onCancel(fn) {
				if (this.cancelled) { try { fn(); } catch (e) {} return; }
				this.hooks.push(fn);
			},
			cancel() {
				if (this.cancelled) return;
				this.cancelled = true;
				for (let fn of this.hooks) { try { fn(); } catch (e) {} }
				this.hooks = [];
			}
		};
	},

	// Fournisseurs sans notion de messages (CLI, Apple) : le contexte et
	// l'historique de la discussion précèdent la question dans l'entrée
	// standard. Pour une annotation, il ne reste que `user`, inchangé.
	flattenPrompt({ user, context, history }) {
		let turns = Array.isArray(history) ? history : [];
		if (!context && !turns.length) return user;
		let parts = [];
		if (context) parts.push(context);
		if (turns.length) {
			parts.push("Conversation so far:\n\n" + turns.map(m =>
				(m.role === "assistant" ? "Assistant: " : "User: ") + m.content).join("\n\n"));
			parts.push("User's new message:\n" + user);
		}
		else parts.push(user);
		return parts.join("\n\n---\n\n");
	},

	// Rend le gabarit de sortie. Une ligne dont TOUTES les variables sont vides
	// est supprimée : sans cela, une référence non résolue laisserait une ligne
	// orpheline du type « <i></i> » dans le commentaire.
	renderTemplate(tpl, vars) {
		let out = [];
		for (let line of String(tpl).split("\n")) {
			let names = [];
			line.replace(/\{\{\s*(\w+)\s*\}\}/g, (m, n) => { names.push(n); return m; });
			if (names.length) {
				let allEmpty = names.every(
					n => !(vars[n] != null && String(vars[n]).trim()));
				if (allEmpty) continue;
			}
			out.push(this.substitute(line, vars));
		}
		return out.join("\n").replace(/\n{3,}/g, "\n\n").trim();
	},

	// Retire d'une liste de citations « (A, 1999 ; B, 2001) » celles qui
	// désignent le document lu (son premier auteur et son année) : quand le
	// passage ne cite rien d'identifiable, le modèle se rabat parfois sur
	// « (Lahire, 2026) » en lisant un livre de Lahire paru en 2026. Seule une
	// valeur faite uniquement de citations est touchée.
	// « (A, 1999) ; (B, 2001) » → « (A, 1999 ; B, 2001) » : une seule forme à
	// contrôler, et celle qu'attend le champ référence.
	mergeCitationGroups(value) {
		let s = String(value || "");
		let t = s.trim().replace(/\.$/, "");
		if (!/^\([^()]+\)(\s*[;,]\s*\([^()]+\))+$/.test(t)) return s;
		return "(" + t.match(/\(([^()]+)\)/g).map(g => g.slice(1, -1).trim()).join(" ; ") + ")";
	},

	stripSelfCitations(value, ctx) {
		let s = this.mergeCitationGroups(value);
		let year = ctx && String(ctx.year || "");
		let first = ctx && String(ctx.authors || "").split(",")[0];
		if (!year || !first || !first.trim()) return s;
		let norm = x => String(x).normalize("NFD").replace(/[\u0300-\u036f]/g, "")
			.toLowerCase().trim();
		let m = s.trim().match(/^\(([^()]+)\)\.?$/);
		if (!m) return s;
		let parts = m[1].split(/\s*;\s*/).filter(Boolean);
		let kept = parts.filter(p => {
			let y = p.match(/(^|[^\d])(\d{4})[a-z]?(?!\d)/);
			if (!y || y[2] !== year) return true;
			let who = norm(p.split(",")[0]).split(/\s+/)[0];
			return who !== norm(first).split(/\s+/)[0];
		});
		if (kept.length === parts.length) return s;
		log("citation du document lu retirée : " + s.trim());
		return kept.length ? "(" + kept.join(" ; ") + ")" : "";
	},

	// Retire d'une liste de citations celles que le passage n'appelle pas : un
	// petit modèle reprend volontiers les exemples du prompt, ou un auteur
	// voisin dans la bibliographie résolue. Quand le passage cite à la manière
	// auteur-année (une année y figure), l'auteur ET l'année doivent s'y lire ;
	// sinon (appel numérique, note de bas de page), l'auteur peut venir des
	// références résolues. Une page qui ne figure ni dans le passage ni dans
	// ces références est ôtée. Seule une valeur faite uniquement de citations
	// est touchée.
	stripUnfoundCitations(value, text, ctx) {
		let s = this.mergeCitationGroups(value);
		let m = s.trim().match(/^\(([^()]+)\)\.?$/);
		if (!m) return s;
		let norm = x => String(x).normalize("NFD").replace(/[\u0300-\u036f]/g, "")
			.toLowerCase();
		let passage = norm(text || "");
		let nominal = /(^|[^\d])(1[5-9]\d\d|20\d\d)[a-z]?(?!\d)/.test(passage);
		let pool = nominal ? passage : passage + "\n" + norm((ctx && ctx.references) || "");
		let digits = new Set((pool.match(/\d+/g) || []));
		let poolTight = pool.replace(/[^a-z0-9]/g, "");
		let PARTICLES = /^(de|du|des|d|van|von|der|den|le|la|les|di|da|del|dos|mc|st)$/;
		let changed = false;
		let parts = m[1].split(/\s*;\s*/).filter(Boolean);
		let kept = [];
		let isName = w => w.length >= 3 && !PARTICLES.test(norm(w)) && !/^(et|and|al)$/i.test(w);
		for (let p of parts) {
			// Initiales du prénom (« H. Simon », « J.-L. Le Moigne ») : une
			// référence auteur-année ne garde que le nom.
			let bare = p.replace(/(^|[\s,&])(?:[A-Z]\.(?:\s*-?\s*[A-Z]\.)*)\s+(?=[A-Z\u00C0-\u00DE])/g, "$1");
			if (bare !== p) { p = bare; changed = true; }
			let ym = p.match(/(^|[^\d])(\d{4})[a-z]?(?!\d)/);
			let year = ym && ym[2];
			// Auteurs : ce qui précède l'année. On garde ceux que la source
			// contient ; un nom parasite (« Eminescu, Nadin, M. ») est ôté sans
			// emporter les autres.
			let authorStr = (ym ? p.slice(0, ym.index + ym[1].length) : p.split(",")[0])
				.replace(/[,\s]+$/, "");
			let names = authorStr.split(/[^A-Za-z\u00C0-\u024F'\u2019-]+/).filter(isName);
			// « Lemoigne » pour « Le Moigne » : on compare aussi sans espaces.
			let present = names.filter(n => pool.includes(norm(n))
				|| poolTight.includes(norm(n).replace(/[^a-z0-9]/g, "")));
			if (names.length && !present.length) { changed = true; continue; }
			if (nominal && year && !digits.has(year)) { changed = true; continue; }
			if (present.length < names.length) {
				changed = true;
				let etal = /\bet al\b/i.test(authorStr) ? " et al." : "";
				p = present.join(" et ") + etal + ", " + p.slice(ym ? ym.index + ym[1].length : authorStr.length)
					.replace(/^[,\s]+/, "");
			}
			// Page citée : chacun de ses nombres doit se lire dans la source. Une
			// page seule qui ouvre une plage de la source (« p. 115 » pour
			// « 115-128 ») est complétée : le modèle tronque volontiers.
			let q = p.replace(/,?\s*pp?\.\s*([\d\s,\-\u2013]+)$/, (all, nums) => {
				let ok = (nums.match(/\d+/g) || []).every(n => digits.has(n));
				if (!ok) { changed = true; return ""; }
				let single = nums.trim().match(/^(\d+)$/);
				if (single) {
					let r = pool.match(new RegExp("(^|[^\\d])" + single[1] + "\\s*[-\\u2013]\\s*(\\d+)(?!\\d)"));
					if (r) {
						changed = true;
						return all.replace(/\d+\s*$/, single[1] + "-" + r[2]);
					}
				}
				return all;
			});
			kept.push(q.trim());
		}
		// Point final après la parenthèse : la valeur est la référence seule.
		if (!changed) return s.trim().replace(/\)\.$/, ")");
		log("citations absentes du passage retirées : " + s.trim() + " → " + kept.join(" ; "));
		return kept.length ? "(" + kept.join(" ; ") + ")" : "";
	},

	// Consigne d'un seul champ : un préambule fixe, la consigne du champ, et
	// les champs déjà écrits comme contexte. Le prompt général de la couleur
	// n'y entre pas : chaque champ porte désormais tout ce qui le concerne.
	FIELD_PREAMBLE: "You write one field of a reading note about a passage highlighted"
		+ " in an academic document. Answer in {{language}}. The document context"
		+ " (title, authors, year, abstract, page) only helps you understand the"
		+ " passage: never cite the document being read as a source, and never use"
		+ " its page.",

	buildSingleFieldPrompt(entry, f, cfg, schema, values) {
		let parts = [this.FIELD_PREAMBLE];
		let head = "Write the field \"" + (f.label || f.name) + "\".";
		if (f.type === "select" && f.options.length) {
			head += " Answer with exactly one of: " + f.options.join(", ") + ".";
		}
		else if (f.type === "check") head += " Answer true or false.";
		parts.push(head + "\n" + String(cfg.prompt).trim());
		let given = schema.filter(g => g !== f && String((values && values[g.name]) || "").trim());
		if (given.length) {
			parts.push("Other fields of this note, already written (context only,"
				+ " do not repeat them):\n" + given.map(g =>
					"- " + (g.label || g.name) + ": " + values[g.name]).join("\n"));
		}
		parts.push("Answer with the value of this field only: no field name, no"
			+ " preamble, no quotation marks.");
		return parts.join("\n\n");
	},

	// Le modèle ouvre parfois sa réponse par le nom du champ, seul sur sa
	// ligne (« Paraphrase. ») ou collé au texte (« Paraphrase. La quête… ») :
	// ce nom n'est pas la valeur.
	dropLabelLine(reply, f) {
		let text = String(reply || "").replace(/^\s+/, "");
		let bare = x => String(x || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "")
			.toLowerCase().replace(/[^a-z0-9]/g, "");
		let m = text.match(/^\**\s*([^.:\n*]{1,60}?)\s*\**\s*(?:[.:\u2013\u2014-]\s*|\n|$)/);
		if (m) {
			let k = bare(m[1]);
			if (k && (k === bare(f.name) || k === bare(f.label))) return text.slice(m[0].length);
		}
		return text;
	},

	// Champs à remplir, décrits pour une sortie imposée : nom, et consigne
	// courte tirée du libellé et du type.
	describeFields(toFill) {
		return toFill.map(f => {
			let d = f.label || f.name;
			if (f.type === "select" && f.options && f.options.length) {
				d += ". One of: " + f.options.join(", ");
			}
			else if (f.type === "check") d += ". \"true\" or \"\"";
			return { name: f.name, description: d + ". Empty string if nothing applies." };
		});
	},

	// Produit le commentaire final d'une annotation : réponse de l'IA seule, ou
	// gabarit mêlant cette réponse ({{ai}}) et des entrées déterministes.
	// Renvoie null si la couleur n'a rien à produire.
	// out (facultatif) reçoit les valeurs finales des champs et les références
	// résolues : la carte d'annotation du lecteur les réaffiche (card-fields.js).
	// trigger : « auto » à la création de l'annotation (seuls les champs réglés
	// sur « automatique » sont demandés au modèle), sinon demande explicite.
	// only : noms des champs à (re)demander au modèle, et eux seuls, même
	// s'ils sont remplis (bouton IA d'un champ dans la carte).
	async buildComment({ text, ctx, color, comment, fields, getRefs, out, trigger, only }) {
		let entry = this.getColorEntry(color);
		if (!entry) return null;

		ctx = ctx || {};
		let schema = this.parseFieldSchema(entry.fields);
		let values = Object.assign({}, fields || {});
		if (Array.isArray(only)) for (let n of only) values[n] = "";
		let wanted = f => !Array.isArray(only) || only.includes(f.name);

		// 0. Références citées : leur résolution ouvre le PDF et parcourt ses
		//    liens internes, soit plusieurs secondes sur un gros document. On ne
		//    la déclenche donc que si quelque chose s'en sert réellement — un
		//    commentaire monté à la main n'a rien à attendre.
		let t0 = Date.now(), tRefs = 0, tAI = 0;
		if (getRefs && !ctx.references) {
			let tplWantsRefs = /\{\{\s*references\s*\}\}/.test(this.effectiveTemplate(entry));
			let promptWantsRefs = this.willCallProvider(entry, values, trigger);
			if (tplWantsRefs || promptWantsRefs) {
				let t = Date.now();
				ctx.references = await getRefs();
				tRefs = Date.now() - t;
			}
		}

		// 1. Champs de type « ai » : chacun a sa propre consigne et ne concerne
		//    que lui. Les champs saisis à la main sont déjà disponibles pour
		//    servir de contexte à ces consignes.
		for (let f of schema) {
			if (f.type !== "ai" || !f.prompt.trim() || !wanted(f)) continue;
			if (String(values[f.name] || "").trim()) continue;
			if (trigger === "auto" && !this._aiFieldAuto(entry, f)) continue;
			try {
				let t = Date.now();
				values[f.name] = await this.generateComment({
					text, ctx, color, comment, fields: values, promptOverride: f.prompt
				});
				tAI += Date.now() - t;
			}
			catch (e) {
				log("champ IA « " + f.name + " » : " + e);
				values[f.name] = "";
			}
		}

		// 2. Le prompt de la couleur renseigne les champs restés vides — et eux
		//    seuls. C'est le lien entre les deux réglages : la réponse est
		//    contrainte aux champs déclarés, pas un commentaire libre. Ce que
		//    vous avez tapé à la main n'est jamais réécrit ; si vous avez tout
		//    rempli, aucun appel n'est fait.
		if (this.entryFillsFields(entry)) {
			let toFill = this.fieldsToFill(schema, values).filter(wanted);
			if (toFill.length) {
				try {
					let t = Date.now();
					let json = this.supportsJSON();
					let reply = await this.generateComment({
						text, ctx, color, comment, fields: values, json,
						jsonFields: json ? this.describeFields(toFill) : null,
						promptOverride: entry.prompt + "\n" + (json
							? this.buildFieldInstructionJSON(toFill, schema, values)
							: this.buildFieldInstruction(toFill, schema, values))
					});
					tAI += Date.now() - t;
					// Le JSON demandé n'est pas garanti : un petit modèle local
					// répond parfois en texte. On relit alors comme avant plutôt
					// que de perdre la réponse.
					let parsed = json ? this.parseJSONReply(reply, toFill) : null;
					if (!parsed) {
						if (json) log("réponse non-JSON : relecture « nom: valeur »");
						parsed = this.parseFieldReply(reply, toFill);
					}
					// Faute de source, le modèle cite parfois le document lu
					// lui-même : jamais une référence secondaire.
					for (let f of toFill) {
						if (typeof parsed[f.name] === "string") {
							parsed[f.name] = this.stripUnfoundCitations(
								this.stripSelfCitations(parsed[f.name], ctx), text, ctx);
						}
					}
					Object.assign(values, parsed);
				}
				catch (e) {
					log("remplissage des champs par l'IA : " + e);
					throw e;
				}
			}
		}

		// 2 bis. Une consigne par champ : une requête courte et ciblée par champ
		//    vide, dans l'ordre des champs ; chacune voit ce qui précède. Un
		//    petit modèle (Apple) s'y retrouve bien mieux que dans une longue
		//    consigne qui décrit tous les champs à la fois.
		let fp = this.fieldPrompts(entry);
		let firstError = null, anyDone = false;
		for (let f of schema) {
			let cfg = fp[f.name];
			if (!cfg || !wanted(f) || String(values[f.name] || "").trim()) continue;
			if (trigger === "auto" && !cfg.auto) continue;
			try {
				let t = Date.now();
				let reply = await this.generateComment({
					text, ctx, color, comment, fields: values,
					promptOverride: this.buildSingleFieldPrompt(entry, f, cfg, schema, values)
				});
				tAI += Date.now() - t;
				let v = this.parseFieldReply(this.dropLabelLine(reply, f), [f])[f.name] || "";
				// « - » (ou « aucune ») : rien à écrire dans ce champ.
				if (/^[\s\-\u2013\u2014.]*$|^(aucune?|none|n\/a|néant|rien)\.?$/i.test(v.trim())) v = "";
				values[f.name] = this.stripUnfoundCitations(
					this.stripSelfCitations(v, ctx), text, ctx);
				anyDone = true;
			}
			catch (e) {
				if (e && e.cancelled) throw e;
				// Réponse vide : le modèle n'a rien trouvé à écrire, ce n'est
				// pas une panne (une référence absente, typiquement).
				if (e && e.empty) { anyDone = true; continue; }
				log("consigne du champ « " + f.name + " » : " + e);
				if (!firstError) firstError = e;
			}
		}
		// Tout a échoué : on le dit, plutôt que d'écrire un commentaire vide.
		if (firstError && !anyDone) throw firstError;

		// 3. Réponse d'IA pour le commentaire ENTIER : uniquement si la
		//    disposition la réclame ({{ai}}) ou s'il n'y a ni champs ni gabarit.
		//    Une couleur dotée de champs se passe donc du modèle par défaut,
		//    même si un prompt est encore renseigné.
		let ai = "";
		if (this.entryNeedsAI(entry)) {
			if (!entry.prompt.trim()) return null;   // rien à demander au modèle
			let t = Date.now();
			ai = await this.generateComment({ text, ctx, color, comment, fields: values });
			tAI += Date.now() - t;
		}

		// Publié pour le relevé de handleItem : « refs » = ouverture du PDF et
		// résolution des citations, « ia » = attente du modèle.
		this._timings = { refs: tRefs, ai: tAI, build: Date.now() - t0 };

		if (out) {
			out.values = values;
			out.refs = ctx.references || "";
		}

		let tpl = this.effectiveTemplate(entry);
		if (!tpl) return ai;

		let vars = this.buildVars({ text, ctx, comment, fields: values });
		vars.ai = ai;
		return this.renderTemplate(tpl, vars);
	},

	// ---- Apple Intelligence (modèle embarqué de macOS) ----
	//
	// macOS 26+ expose le modèle Apple Intelligence via le framework
	// FoundationModels, accessible uniquement depuis du code Swift : il n'existe
	// ni endpoint HTTP ni CLI fourni. Annota écrit donc un petit programme Swift,
	// le compile UNE FOIS (quelques secondes) dans le répertoire de données
	// Zotero, puis réutilise le binaire. Il est recompilé dès que sa source
	// change d'une version d'Annota à l'autre. Tout reste sur la machine.
	// La requête passe en JSON sur l'entrée standard ; quand des champs sont
	// fournis, le modèle est contraint à les renseigner (génération guidée),
	// ce qui épargne au petit modèle d'Apple d'inventer sa propre mise en forme.
	APPLE_SWIFT_SOURCE: [
		"import Foundation",
		"import FoundationModels",
		"",
		"// Annota : pont vers le modèle embarqué d'Apple Intelligence.",
		"// Entrée standard : JSON { instructions, prompt, fields?, temperature? }.",
		"// fields : [{ name, description }] → réponse JSON imposée (génération guidée).",
		"// Codes de sortie : 2 indisponible, 3 contexte trop long, 4 refus, 1 autre.",
		"",
		"struct Field: Decodable { let name: String; let description: String? }",
		"struct Request: Decodable {",
		"    let instructions: String?",
		"    let prompt: String",
		"    let fields: [Field]?",
		"    let temperature: Double?",
		"}",
		"",
		"func fail(_ code: Int32, _ msg: String) -> Never {",
		"    FileHandle.standardError.write((msg + \"\\n\").data(using: .utf8)!)",
		"    exit(code)",
		"}",
		"",
		"let input = FileHandle.standardInput.readDataToEndOfFile()",
		"guard let req = try? JSONDecoder().decode(Request.self, from: input) else {",
		"    fail(1, \"invalid request\")",
		"}",
		"",
		"let model = SystemLanguageModel(guardrails: .permissiveContentTransformations)",
		"switch model.availability {",
		"case .available: break",
		"case .unavailable(.appleIntelligenceNotEnabled): fail(2, \"appleIntelligenceNotEnabled\")",
		"case .unavailable(.deviceNotEligible): fail(2, \"deviceNotEligible\")",
		"case .unavailable(.modelNotReady): fail(2, \"modelNotReady\")",
		"case .unavailable(let other): fail(2, \"\\(other)\")",
		"}",
		"",
		"let sem = DispatchSemaphore(value: 0)",
		"var out = \"\", code: Int32 = 0, err = \"\"",
		"Task {",
		"    do {",
		"        let instr = req.instructions ?? \"\"",
		"        let session = instr.isEmpty",
		"            ? LanguageModelSession(model: model)",
		"            : LanguageModelSession(model: model, instructions: instr)",
		"        var options = GenerationOptions()",
		"        if let t = req.temperature { options = GenerationOptions(temperature: t) }",
		"        if let fields = req.fields, !fields.isEmpty {",
		"            let root = DynamicGenerationSchema(",
		"                name: \"Fields\",",
		"                properties: fields.map {",
		"                    DynamicGenerationSchema.Property(",
		"                        name: $0.name, description: $0.description,",
		"                        schema: DynamicGenerationSchema(type: String.self))",
		"                })",
		"            let schema = try GenerationSchema(root: root, dependencies: [])",
		"            let r = try await session.respond(to: req.prompt, schema: schema, options: options)",
		"            out = r.content.jsonString",
		"        } else {",
		"            let r = try await session.respond(to: req.prompt, options: options)",
		"            out = r.content",
		"        }",
		"    } catch let e as LanguageModelSession.GenerationError {",
		"        switch e {",
		"        case .exceededContextWindowSize: code = 3",
		"        case .guardrailViolation, .refusal: code = 4",
		"        default: code = 1",
		"        }",
		"        err = \"\\(e)\"",
		"    } catch {",
		"        // macOS 27 signale ces cas autrement : on les reconnaît au message.",
		"        err = \"\\(error)\"",
		"        let m = err.lowercased()",
		"        if m.contains(\"context\") && (m.contains(\"exceed\") || m.contains(\"too long\")) { code = 3 }",
		"        else if m.contains(\"guardrail\") || m.contains(\"refus\") || m.contains(\"unsafe\") { code = 4 }",
		"        else { code = 1 }",
		"    }",
		"    sem.signal()",
		"}",
		"sem.wait()",
		"if code != 0 { fail(code, err) }",
		"print(out)"
	].join("\n"),

	// Répertoire où déposer la source et le binaire.
	_appleDir() {
		try {
			if (Zotero.DataDirectory && Zotero.DataDirectory.dir) return Zotero.DataDirectory.dir;
		}
		catch (e) { /* ignore */ }
		return Zotero.getTempDirectory().path;
	},

	// Compile le binaire si nécessaire, renvoie son chemin.
	async ensureAppleBinary(Subprocess) {
		let custom = String(getPref("applePath", "")).trim();
		if (custom) return custom;

		let dir = this._appleDir();
		let bin = PathUtils.join(dir, "annota-apple-ai");
		let srcPath = PathUtils.join(dir, "annota-apple-ai.swift");
		if (this._appleReady === bin) return bin;
		if (await IOUtils.exists(bin) && await IOUtils.exists(srcPath)) {
			let current = "";
			try { current = await IOUtils.readUTF8(srcPath); } catch (e) {}
			if (current === this.APPLE_SWIFT_SOURCE) {
				this._appleReady = bin;
				return bin;
			}
		}
		// Compilations concurrentes (plusieurs annotations d'un coup) : une seule.
		if (this._appleCompiling) return this._appleCompiling;
		this._appleCompiling = this._compileApple(Subprocess, dir, bin, srcPath)
			.finally(() => { this._appleCompiling = null; });
		return this._appleCompiling;
	},

	// La source de référence n'est écrite qu'une fois le binaire en place :
	// une compilation interrompue ne laisse jamais croire à un binaire à jour.
	async _compileApple(Subprocess, dir, bin, srcPath) {
		let tmp = bin + ".tmp";
		let tmpSrc = PathUtils.join(dir, "annota-apple-ai.tmp.swift");
		await IOUtils.writeUTF8(tmpSrc, this.APPLE_SWIFT_SOURCE);

		let swiftc = String(getPref("swiftcPath", "/usr/bin/swiftc")).trim() || "/usr/bin/swiftc";
		let proc;
		try {
			proc = await Subprocess.call({
				command: swiftc,
				arguments: ["-O", "-o", tmp, tmpSrc],
				stderr: "pipe"
			});
		}
		catch (e) {
			throw new Error("swiftc introuvable (" + swiftc + ") — installez les "
				+ "Xcode Command Line Tools : xcode-select --install");
		}
		let errText = "", c;
		while ((c = await proc.stderr.readString()) !== "") errText += c;
		let { exitCode } = await proc.wait();
		try { await IOUtils.remove(tmpSrc); } catch (e) {}
		if (exitCode !== 0 || !(await IOUtils.exists(tmp))) {
			let detail = (errText.split("\n").find(l => /error:/.test(l)) || errText.trim()
				|| "code " + exitCode).slice(0, 300);
			throw new Error(this.t("err.apple.compile", { detail }));
		}
		await IOUtils.move(tmp, bin);
		await IOUtils.writeUTF8(srcPath, this.APPLE_SWIFT_SOURCE);
		log("Binaire Apple Intelligence compilé : " + bin);
		this._appleReady = bin;
		return bin;
	},

	// Codes de sortie de l'utilitaire : 2 indisponible, 3 contexte trop long,
	// 4 refus du modèle. Aucun ne se répare en réessayant tel quel.
	async callApple(prompt, opts = {}) {
		let Subprocess;
		try {
			({ Subprocess } = ChromeUtils.importESModule(
				"resource://gre/modules/Subprocess.sys.mjs"));
		}
		catch (e) {
			throw new Error("Subprocess indisponible : " + (e.message || e));
		}
		let bin = await this.ensureAppleBinary(Subprocess);

		let temp = parseFloat(getPref("temperature", 0.2));
		let req = {
			instructions: prompt.system || "",
			prompt: this.flattenPrompt(prompt),
			temperature: isNaN(temp) ? 0.2 : temp
		};
		if (opts.json && Array.isArray(opts.jsonFields) && opts.jsonFields.length) {
			req.fields = opts.jsonFields;
		}
		// Une seule requête à la fois : le modèle embarqué est partagé, et
		// plusieurs processus simultanés (rafale d'annotations) le font échouer.
		let prev = this._appleQueue || Promise.resolve();
		let release;
		this._appleQueue = new Promise(r => { release = r; });
		await prev.catch(() => {});
		try {
			return await this._runApple(Subprocess, bin, req, opts);
		}
		catch (e) {
			// Fenêtre du modèle d'Apple (4 096 à 8 192 jetons selon macOS) dépassée : on
			// retente avec le seul passage et ses références, sans le reste du
			// contexte du document.
			if (e.appleCode !== 3 || !prompt.compact) throw e;
			log("Apple Intelligence : contexte trop long, nouvel essai allégé");
			req.prompt = this.flattenPrompt(Object.assign({}, prompt, { user: prompt.compact }));
			return await this._runApple(Subprocess, bin, req, opts);
		}
		finally {
			release();
		}
	},

	async _runApple(Subprocess, bin, req, opts) {
		let proc = await Subprocess.call({ command: bin, arguments: [], stderr: "pipe" });
		let killTimer = setTimeout(() => { try { proc.kill(); } catch (e) {} },
			opts.timeout || 120000);
		if (opts.cancel) opts.cancel.onCancel(() => { try { proc.kill(); } catch (e) {} });
		try {
			await proc.stdin.write(JSON.stringify(req));
			await proc.stdin.close();

			let out = "", chunk;
			while ((chunk = await proc.stdout.readString()) !== "") out += chunk;
			let errText = "", ce;
			while ((ce = await proc.stderr.readString()) !== "") errText += ce;

			let { exitCode } = await proc.wait();
			if (exitCode !== 0) {
				let detail = errText.trim();
				let msg;
				if (exitCode === 2) {
					let key = { appleIntelligenceNotEnabled: "err.apple.off",
						modelNotReady: "err.apple.notready",
						deviceNotEligible: "err.apple.device" }[detail];
					msg = key ? this.t(key) : this.t("err.apple.unavailable", { detail });
				}
				else if (exitCode === 3) msg = this.t("err.apple.toolong");
				else if (exitCode === 4) msg = this.t("err.apple.refused");
				else msg = "Apple Intelligence (code " + exitCode + ") : "
					+ (detail || "pas de détail").slice(0, 300);
				let err = new Error(msg);
				err.appleCode = exitCode;
				if (exitCode >= 2 && exitCode <= 4) err.status = 400;   // pas de nouvel essai
				throw err;
			}
			if (!out.trim()) {
				let err = new Error("Réponse vide d'Apple Intelligence");
				err.empty = true;
				throw err;
			}
			if (req.fields) return out.trim();
			return opts.raw ? out.trim() : this.sanitize(out);
		}
		finally {
			clearTimeout(killTimer);
		}
	},

	// ---- Claude Code CLI : emplacement, modèles, niveaux d'effort ----
	//
	// Le CLI ne liste pas les modèles d'un compte ; son aide, en revanche,
	// annonce les alias qu'il accepte (« 'fable', 'opus', or 'sonnet' ») et les
	// niveaux d'effort (« (low, medium, high, xhigh, max) »). On la lit plutôt
	// que de figer ces listes : elles suivent ainsi la version installée.

	_cliResolved: new Map(),
	_cliNoEffort: false,

	// Emplacements habituels, pour retrouver `claude` quand Zotero ne voit
	// pas le PATH du terminal.
	cliCandidates() {
		let home = "";
		try { home = Services.dirsvc.get("Home", Ci.nsIFile).path; } catch (e) {}
		let j = (...p) => home ? PathUtils.join(home, ...p) : "";
		return [
			j(".local", "bin", "claude"), j(".claude", "local", "claude"),
			"/opt/homebrew/bin/claude", "/usr/local/bin/claude", "/usr/bin/claude",
			j(".npm-global", "bin", "claude"), j(".volta", "bin", "claude"),
			j(".bun", "bin", "claude"), j("bin", "claude")
		].filter(Boolean);
	},

	// Chemin absolu de l'exécutable, ou "" s'il est introuvable.
	async resolveCLIPath(cmd) {
		cmd = String(cmd || "").trim() || "claude";
		if (this._cliResolved.has(cmd)) return this._cliResolved.get(cmd);
		let found = "";
		try {
			if (PathUtils.isAbsolute(cmd) && await IOUtils.exists(cmd)) found = cmd;
		}
		catch (e) {}
		if (!found) {
			try {
				let { Subprocess } = ChromeUtils.importESModule(
					"resource://gre/modules/Subprocess.sys.mjs");
				found = await Subprocess.pathSearch(cmd);
			}
			catch (e) { /* pas dans le PATH de Zotero */ }
		}
		if (!found) {
			for (let c of this.cliCandidates()) {
				try { if (await IOUtils.exists(c)) { found = c; break; } } catch (e) {}
			}
		}
		if (found) this._cliResolved.set(cmd, found);
		return found;
	},

	// Lit le bloc d'aide d'une option : sa ligne et les suivantes jusqu'à
	// l'option suivante.
	parseCLIHelp(text) {
		let lines = String(text || "").split("\n");
		let block = (flag) => {
			let re = new RegExp("^\\s*(?:-\\w,\\s*)?" + flag + "(?![\\w-])");
			let i = lines.findIndex(l => re.test(l));
			if (i < 0) return "";
			let out = [lines[i]];
			for (let k = i + 1; k < lines.length && !/^\s*-/.test(lines[k]) && lines[k].trim(); k++) {
				out.push(lines[k]);
			}
			return out.join(" ");
		};
		let models = [];
		block("--model").replace(/'([\w.\-\[\]]+)'/g, (m, n) => {
			if (!models.includes(n)) models.push(n);
			return m;
		});
		let eff = block("--effort");
		let efforts = [];
		let paren = eff.match(/\(([^)]*)\)/);
		if (paren) {
			efforts = paren[1].split(/[,|/]/).map(x => x.trim().toLowerCase())
				.filter(x => /^[a-z]+$/.test(x));
		}
		return { models, efforts, effort: !!eff };
	},

	// Interroge le CLI installé et mémorise ce qu'il annonce (préférence
	// cliCaps, relue par les réglages et la discussion).
	async probeCLI(pathOverride) {
		let { Subprocess } = ChromeUtils.importESModule(
			"resource://gre/modules/Subprocess.sys.mjs");
		let wanted = String(pathOverride || getPref("cliPath", "claude")).trim() || "claude";
		this._cliResolved.delete(wanted);
		let cmd = await this.resolveCLIPath(wanted);
		if (!cmd) {
			throw new Error(this.t("err.cli.notfound"));
		}
		let workdir;
		try { workdir = Zotero.getTempDirectory().path; } catch (e) { workdir = undefined; }
		let run = async (args) => {
			let proc = await Subprocess.call({ command: cmd, arguments: args, workdir,
				stderr: "stdout" });
			let timer = setTimeout(() => { try { proc.kill(); } catch (e) {} }, 15000);
			try {
				let out = "", c;
				while ((c = await proc.stdout.readString()) !== "") out += c;
				await proc.wait();
				return out;
			}
			finally { clearTimeout(timer); }
		};
		let version = (await run(["--version"])).trim();
		let caps = this.parseCLIHelp(await run(["--help"]));
		caps.version = (version.match(/\d+\.\d+\.\d+/) || [version.slice(0, 40)])[0];
		caps.path = cmd;
		caps.ts = Date.now();
		Zotero.Prefs.set(PREF_BRANCH + "cliCaps", JSON.stringify(caps));
		this._cliNoEffort = !caps.effort;
		return caps;
	},

	cliCaps() {
		try { return JSON.parse(String(getPref("cliCaps", "") || "")) || null; }
		catch (e) { return null; }
	},

	// Claude Code CLI local (`claude -p`). Utilise l'abonnement connecté du CLI,
	// pas l'API facturée au token. Aucune clé API : l'authentification est celle
	// de `claude` sur la machine. Lent (démarrage à froid par appel).
	async callCLI(prompt, opts = {}) {
		let { system } = prompt;
		let Subprocess;
		try {
			({ Subprocess } = ChromeUtils.importESModule(
				"resource://gre/modules/Subprocess.sys.mjs"));
		}
		catch (e) {
			throw new Error("Subprocess indisponible : " + (e.message || e));
		}

		let wanted = String(getPref("cliPath", "claude")).trim() || "claude";
		// Un nom nu (« claude ») est cherché dans le PATH puis aux emplacements
		// habituels : Zotero ne voit pas le PATH du terminal.
		let cmd = (await this.resolveCLIPath(wanted)) || wanted;
		let model = String(opts.model || getPref("cliModel", "")).trim();
		let effort = String(opts.effort !== undefined ? opts.effort
			: getPref("cliEffort", "")).trim();
		if (this._cliNoEffort) effort = "";
		let args = ["-p", "--output-format", "text"];
		if (model) args.push("--model", model);
		if (effort) args.push("--effort", effort);
		if (system) args.push("--append-system-prompt", system);

		// Répertoire de travail neutre : évite de charger un CLAUDE.md de projet.
		let workdir;
		try { workdir = Zotero.getTempDirectory().path; } catch (e) { workdir = undefined; }

		let proc;
		try {
			proc = await Subprocess.call({
				command: cmd,
				arguments: args,
				workdir,
				stderr: "pipe"
			});
		}
		catch (e) {
			throw new Error("Impossible de lancer le CLI « " + cmd + " » : " + (e.message || e));
		}

		// Garde-fou : tuer le process s'il dépasse le délai (ex. non connecté).
		let killTimer = setTimeout(() => { try { proc.kill(); } catch (e) {} },
			opts.timeout || 120000);
		if (opts.cancel) opts.cancel.onCancel(() => { try { proc.kill(); } catch (e) {} });
		try {
			// Le contexte passe par l'entrée standard, jamais par un argument :
			// un document entier dépasserait la taille maximale d'un argument.
			await proc.stdin.write(this.flattenPrompt(prompt));
			await proc.stdin.close();

			let out = "", chunk;
			while ((chunk = await proc.stdout.readString()) !== "") out += chunk;
			let errText = "", ce;
			while ((ce = await proc.stderr.readString()) !== "") errText += ce;

			let { exitCode } = await proc.wait();
			// CLI trop ancien pour --effort : on s'en passe plutôt que d'échouer.
			if (exitCode !== 0 && effort && /unknown option.*effort|effort.*unknown/i.test(errText)) {
				log("--effort refusé par ce CLI : appel sans niveau d'effort");
				this._cliNoEffort = true;
				clearTimeout(killTimer);
				return this.callCLI(prompt, Object.assign({}, opts, { effort: "" }));
			}
			if (exitCode !== 0) {
				throw new Error("CLI code " + exitCode + " : "
					+ (errText.trim() || "(pas de sortie d'erreur)").slice(0, 300));
			}
			if (!out.trim()) {
				let err = new Error("Réponse vide du CLI");
				err.empty = true;
				throw err;
			}
			return opts.raw ? out.trim() : this.sanitize(out);
		}
		finally {
			clearTimeout(killTimer);
		}
	},

	// Fournisseur compatible OpenAI (Mistral par défaut).
	async callOpenAI({ system, user, context, history }, opts = {}) {
		let cfg = this.chatConfig(opts.provider);
		if (cfg.requiresKey && !cfg.apiKey) throw new Error("API key missing");
		if (!cfg.endpoint) throw new Error("Endpoint not set");
		let temp = parseFloat(getPref("temperature", 0.2));
		if (isNaN(temp)) temp = 0.2;
		temp = Math.max(0, Math.min(2, temp));

		// Le contexte de la discussion (document, sources) rejoint les
		// consignes : il reste en tête quel que soit le nombre de tours.
		let messages = [];
		let sys = [system, context].filter(x => x && String(x).trim()).join("\n\n");
		if (sys) messages.push({ role: "system", content: sys });
		for (let m of (Array.isArray(history) ? history : [])) {
			messages.push({ role: m.role === "assistant" ? "assistant" : "user",
				content: String(m.content || "") });
		}
		messages.push({ role: "user", content: user });

		let headers = { "Content-Type": "application/json" };
		// Ollama ignore l'autorisation : on n'envoie l'en-tête que si une clé existe.
		if (cfg.apiKey) headers["Authorization"] = "Bearer " + cfg.apiKey;

		let payload = { model: opts.model || cfg.model, temperature: temp, messages,
			stream: false };
		// Sortie structurée : le modèle rend un objet JSON au lieu d'un texte
		// libre qu'il faut relire à la regex. Mistral et Ollama l'acceptent.
		if (opts.json) payload.response_format = { type: "json_object" };

		let resp = await this.httpJSON(cfg.endpoint, headers, payload,
			opts.provider, opts.timeout, opts.cancel);

		let data = resp.response;
		let content = data && data.choices && data.choices[0]
			&& data.choices[0].message && data.choices[0].message.content;
		if (!content) throw new Error("Empty API response");
		return opts.raw ? String(content).trim() : this.sanitize(content);
	},

	// POST JSON commun, avec message d'erreur lisible.
	async httpJSON(url, headers, payload, override, timeoutMs, cancel) {
		let prov = this.provider(override);
		// Un modèle local doit d'abord être chargé en mémoire : délai plus large.
		let timeout = timeoutMs || (prov === "ollama" ? 180000 : 45000);
		try {
			return await Zotero.HTTP.request("POST", url, {
				headers,
				body: JSON.stringify(payload),
				responseType: "json",
				timeout,
				// Zotero remet une fonction d'abandon : le « Stop » de la discussion.
				cancellerReceiver: cancel ? (fn => cancel.onCancel(fn)) : undefined
			});
		}
		catch (e) {
			let status = e && e.xmlhttp ? e.xmlhttp.status : "?";
			let raw = "";
			try { raw = e.xmlhttp ? e.xmlhttp.responseText : ""; } catch (e2) {}

			// Extraire le message de l'API plutôt que d'afficher le JSON brut :
			// « model 'llama3.1' not found » est autrement noyé dans l'objet.
			let msg = "";
			try {
				let d = JSON.parse(raw);
				msg = (d && d.error && (d.error.message || d.error))
					|| (d && d.message) || "";
				if (typeof msg !== "string") msg = JSON.stringify(msg);
			}
			catch (e2) { /* pas du JSON */ }
			if (!msg) msg = raw.slice(0, 200);

			// Aide ciblée sur les deux échecs Ollama les plus fréquents.
			if (prov === "ollama") {
				if (/not found/i.test(msg)) {
					msg += " — pick an installed model in Preferences → Annota "
						+ "(tags matter: « llama3.1:8b », not « llama3.1 »).";
				}
				else if (!status || status === 0) {
					msg = "Ollama unreachable — is it running? (" + msg + ")";
				}
			}
			// Le statut est porté par l'erreur : décider de réessayer sur le
			// libellé serait dépendre d'une chaîne de caractères, alors que
			// « 401 » est une donnée.
			let err = new Error("API (HTTP " + status + ") " + msg);
			err.status = (typeof status === "number") ? status : 0;
			throw err;
		}
	},

	// ---- Traitement a posteriori (menu contextuel) ----

	// Rassemble les annotations éligibles à partir d'une sélection : items
	// classiques, pièces jointes, ou annotations sélectionnées directement.
	async collectAnnotations(items) {
		let out = [];
		let seen = new Set();

		let push = (ann) => {
			if (ann && !seen.has(ann.id)) { seen.add(ann.id); out.push(ann); }
		};

		for (let item of items) {
			try {
				if (item.isAnnotation && item.isAnnotation()) { push(item); continue; }

				let attachments = [];
				if (item.isAttachment && item.isAttachment()) {
					attachments = [item];
				}
				else if (item.isRegularItem && item.isRegularItem()) {
					let ids = item.getAttachments();
					attachments = await Zotero.Items.getAsync(ids);
				}

				for (let att of attachments) {
					if (!att || !att.isFileAttachment || !att.isFileAttachment()) continue;
					for (let ann of att.getAnnotations()) push(ann);
				}
			}
			catch (e) {
				log("collectAnnotations: " + e);
			}
		}
		return out;
	},

	// Annotation traitable ? (type ciblé, texte non vide, bibliothèque modifiable)
	isEligible(ann, overwrite, failedOnly) {
		if (!ann || !ann.isAnnotation || !ann.isAnnotation()) return false;
		if (!this.targetTypes().includes(ann.annotationType)) return false;
		if (ann.library && ann.library.editable === false) return false;
		if (ann.annotationType !== "image" && !(ann.annotationText || "").trim()) return false;
		// « Rejouer les échecs » ne regarde que les annotations marquées, et les
		// reprend quel que soit leur commentaire — c'est bien un remplacement.
		if (failedOnly) return this.hasFailedTag(ann);
		if ((ann.annotationComment || "").trim() && !overwrite) return false;
		return true;
	},

	// Lance la génération sur la sélection courante de la fenêtre.
	// Volontairement indépendant de la préférence « enabled » : l'action est explicite.
	async runBatch(window, opts = {}) {
		let overwrite = !!opts.overwrite;

		let notReady = this.providerReadyError();
		if (notReady) {
			toast("Annota", notReady, "error");
			return;
		}

		let selected;
		try {
			selected = window.ZoteroPane.getSelectedItems();
		}
		catch (e) {
			log("runBatch: sélection illisible : " + e);
			return;
		}
		if (!selected || !selected.length) return;

		let all = await this.collectAnnotations(selected);
		return this.processAnnotations(all, opts);
	},

	// Traitement commun : bibliothèque (menu contextuel) et lecteur (annotation
	// ciblée). `all` = annotations candidates, déjà collectées.
	async processAnnotations(all, opts = {}) {
		let overwrite = !!opts.overwrite || !!opts.failedOnly;
		let eligible = all.filter(a => this.isEligible(a, overwrite, opts.failedOnly));

		// Les couleurs sans prompt sont ignorées : on les compte à part pour
		// pouvoir l'expliquer, sinon l'absence de résultat serait incompréhensible.
		let targets = [];
		let noPrompt = 0;
		for (let a of eligible) {
			// getColorEntry, pas getPromptForColor : une couleur peut être active
			// avec un gabarit ou des champs seuls (commentaire déterministe).
			if (this.getColorEntry(this.keyForItem(a))) targets.push(a);
			else noPrompt++;
		}

		if (!targets.length) {
			let why;
			if (noPrompt) why = this.t("batch.skipped", { n: noPrompt });
			else if (opts.failedOnly) why = this.t("batch.noretry");
			else if (all.length) why = this.t("batch.nothing");
			else why = this.t("batch.none");
			toast("Annota", why);
			return;
		}

		let pw = new Zotero.ProgressWindow({ closeOnClick: false });
		pw.changeHeadline("Annota");
		let bar = new pw.ItemProgress(
			"chrome://zotero/skin/tick.png",
			this.t("batch.progress", { i: 0, n: targets.length })
		);
		pw.show();

		let ok = 0, failed = 0;
		for (let i = 0; i < targets.length; i++) {
			let ann = targets[i];
			try {
				let annText = ann.annotationType === "image"
					? await this.areaText(ann) : (ann.annotationText || "").trim();
				let ctx = this.getContext(ann);
				// Le menu contextuel traite toutes les couleurs ayant un prompt,
				// « auto » ou « manuel ». Le commentaire existant (paraphrase
				// manuelle) est transmis via {{comment}}.
				let built = {};
				let comment = await this.buildComment({
					text: annText,
					ctx,
					color: this.keyForItem(ann),
					comment: (ann.annotationComment || "").trim(),
					fields: opts.fields,
					getRefs: () => this.getReferences(ann, annText),
					out: built
				});
				if (comment === null || !String(comment).trim()) {
					failed++;
					await this.markFailed(ann.id, "résultat vide");
					continue;
				}
				let fresh = await Zotero.Items.getAsync(ann.id);
				if (fresh) {
					this.rememberFields(fresh, built, comment);
					fresh.annotationComment = comment;
					this.setFailedTag(fresh, false);
					await fresh.saveTx();
					ok++;
				}
			}
			catch (e) {
				failed++;
				log("runBatch item " + ann.id + " : " + e);
				await this.markFailed(ann.id, String(e.message || e));
			}
			bar.setProgress(Math.round(((i + 1) / targets.length) * 100));
			bar.setText(this.t("batch.progress", { i: i + 1, n: targets.length }));
		}

		bar.setProgress(100);
		let summary = this.t("batch.done", { n: ok });
		if (failed) {
			let tag = this.failedTag();
			summary += this.t("batch.failed", { n: failed })
				+ (tag ? this.t("batch.tagged", { tag }) : this.t("batch.debug"));
		}
		if (noPrompt) summary += this.t("batch.nocfg", { n: noPrompt });
		bar.setText(summary);
		pw.startCloseTimer(failed ? 8000 : 4000);
		log("runBatch terminé : " + ok + " ok, " + failed + " échecs, "
			+ noPrompt + " sans prompt");
	},

	// ---- Formulaire de champs dans le popup de sélection ----
	//
	// Hook officiel « renderTextSelectionPopup » : la fenêtre qui apparaît quand
	// on sélectionne du texte, AVANT que l'annotation existe. On y saisit les
	// champs, puis on valide en choisissant une couleur de surlignage dans le
	// popup de Zotero ; l'annotation créée récupère les valeurs.
	//
	// Cliquer une pastille CRÉE l'annotation : il n'existe pas d'étape « choisir
	// la couleur puis valider ». On n'affiche donc pas la couleur retenue, on
	// affiche celle que vous vous apprêtez à cliquer — le survol des pastilles
	// de Zotero pilote le groupe de champs. À défaut, nos propres pastilles.

	_selectionListener: null,
	_pendingFields: null,          // { text, values, ts, color }
	_pendingOlder: [],             // saisies d'une sélection précédente, non consommées
	_lastColor: null,              // dernière couleur réellement traitée

	// Union des champs de toutes les couleurs, dédoublonnée par nom.
	// Conservée comme repli quand aucune couleur n'est désignable.
	allFieldsSchema() {
		let seen = new Set(), out = [];
		for (let c of this.COLORS) {
			for (let f of this.fieldsForColor(c.hex)) {
				if (seen.has(f.name)) continue;
				seen.add(f.name);
				out.push(f);
			}
		}
		return out;
	},

	// Champs saisissables d'une couleur (les champs « ai » sont écrits par le
	// modèle, jamais par vous).
	visibleFieldsFor(hex) {
		return this.fieldsForColor(hex).filter(f => f.type !== "ai");
	},

	// Couleurs ayant au moins un champ à saisir.
	colorsWithFields() {
		return this.COLORS.filter(c => this.visibleFieldsFor(c.hex).length);
	},

	// Groupe affiché tant qu'aucune pastille n'a été désignée : la dernière
	// couleur utilisée, parce qu'on surligne rarement une seule fois.
	defaultFieldColor() {
		let withFields = this.colorsWithFields();
		if (!withFields.length) return null;
		if (this._lastColor && withFields.some(c => c.hex === this._lastColor)) {
			return this._lastColor;
		}
		return withFields[0].hex;
	},

	// Pastilles du popup de Zotero. selection-popup.js les rend dans
	// « .colors > .color-button », au même index que ANNOTATION_COLORS — donc au
	// même index que Zotero.Annotations.COLORS, d'où notre propre liste. Nos
	// champs étant injectés dans ce popup (CustomSections), on remonte jusqu'à
	// lui. Un nombre de boutons inattendu = version qu'on ne sait pas lire :
	// on renvoie null plutôt que d'associer des couleurs au hasard.
	readerColorButtons(node) {
		try {
			let root = node && node.parentNode;
			while (root && !(root.classList
					&& root.classList.contains && root.classList.contains("selection-popup"))) {
				root = root.parentNode;
			}
			if (!root || typeof root.querySelectorAll !== "function") return null;
			let btns = Array.prototype.slice.call(
				root.querySelectorAll(".colors .color-button"));
			return btns.length === this.COLORS.length ? btns : null;
		}
		catch (e) {
			log("readerColorButtons: " + e);
			return null;
		}
	},

	// Valeurs mises de côté pour un passage donné (validité : 10 minutes).
	// Zotero normalise le texte à l'enregistrement (retours à la ligne, césures,
	// espaces) : une égalité stricte avec le texte vu au moment de la sélection
	// échoue presque toujours. On compare donc une forme normalisée, puis un
	// préfixe, et à défaut on retient une saisie très récente — le geste étant
	// « je tape puis je clique une couleur » dans la foulée.
	_normText(t) {
		return String(t || "")
			.replace(/[\u00AD]/g, "")          // césures conditionnelles
			.replace(/-\s*\n\s*/g, "")         // mots coupés en fin de ligne
			.replace(/\s+/g, " ")
			.trim()
			.toLowerCase();
	},

	// consume=false : consulter sans effacer (pour décider s'il faut agir).
	_matchPending(text, consume) {
		let now = Date.now();
		this._pendingOlder = this._pendingOlder.filter(x => now - x.ts <= 600000);
		if (this._pendingFields && now - this._pendingFields.ts > 600000) this._pendingFields = null;
		let b = this._normText(text);
		let same = x => this._normText(x.text) === b;
		let p = this._pendingFields;
		// Une autre sélection a pu être ouverte depuis : la saisie faite pour
		// ce passage exact a été mise de côté.
		if (b && !(p && same(p))) {
			let old = this._pendingOlder.find(same);
			if (old) {
				if (consume) this._pendingOlder = this._pendingOlder.filter(x => x !== old);
				return old.values;
			}
		}
		if (!p) return null;
		let age = now - p.ts;

		let a = this._normText(p.text);
		let how = "";
		if (a && b && a === b) how = "texte identique";
		else if (a && b && (a.startsWith(b.slice(0, 40)) || b.startsWith(a.slice(0, 40)))) {
			how = "préfixe commun";
		}
		else if (age < 60000) how = "saisie récente (" + Math.round(age / 1000) + " s)";

		if (!how) {
			log("champs en attente non appliqués : le passage ne correspond pas");
			return null;
		}
		if (consume) {
			this._pendingFields = null;   // consommé une seule fois
			log("champs appliqués (" + how + ")");
		}
		return p.values;
	},

	peekPendingFields(text) { return this._matchPending(text, false); },
	takePendingFields(text) { return this._matchPending(text, true); },

	// Y a-t-il au moins une valeur non vide ? Un formulaire laissé vierge ne
	// doit pas déclencher une génération sur une couleur « à la demande ».
	_hasFilledValues(values) {
		return !!values && Object.keys(values).some(k => String(values[k] || "").trim());
	},

	registerSelectionForm() {
		try {
			if (!Zotero.Reader || !Zotero.Reader.registerEventListener) return;
			this._selectionListener = (event) => {
				try { this._renderSelectionForm(event); }
				catch (e) { log("renderTextSelectionPopup: " + e); }
				// « Ask Annota » : la sélection part dans la discussion.
				try { if (AnnotaChat) AnnotaChat.renderAskButton(event); }
				catch (e) { log("renderAskButton: " + e); }
			};
			Zotero.Reader.registerEventListener(
				"renderTextSelectionPopup", this._selectionListener, "annota@equiriconi");
			log("Formulaire de sélection enregistré");
		}
		catch (e) {
			log("registerSelectionForm: " + e);
		}
	},

	unregisterSelectionForm() {
		try {
			if (this._selectionListener && Zotero.Reader
					&& Zotero.Reader.unregisterEventListener) {
				Zotero.Reader.unregisterEventListener(
					"renderTextSelectionPopup", this._selectionListener);
			}
		}
		catch (e) { /* ignore */ }
		this._selectionListener = null;
	},

	// Le lecteur de Zotero réserve des touches SEULES à ses raccourcis : « r » et
	// « l » lancent la lecture vocale, « h » et « u » annotent, l'espace met en
	// pause. Il les écoute en PHASE DE CAPTURE sur la fenêtre
	// (keyboard-manager.js : addEventListener('keydown', …, true)), donc bien
	// avant que la frappe n'atteigne nos champs : aucun stopPropagation posé
	// sur le formulaire ne peut arriver à temps.
	//
	// Sa seule échappatoire est le test isTextBox(event.target), qui vaut
	// (lib/utilities.js) :
	//     ['INPUT'].includes(node.nodeName) && node.type === 'text'
	//         || node.getAttribute('contenteditable') === 'true'
	//
	// Autrement dit un <input type="text"> est épargné, mais PAS un
	// <textarea>, ni un <select>, ni une case à cocher — d'où une lecture
	// vocale déclenchée en tapant une paraphrase contenant un « r », et jamais
	// en remplissant le titre. On coche donc la seconde condition : l'attribut
	// contenteditable est inerte sur un contrôle de formulaire, mais il suffit
	// à faire reconnaître le champ comme zone de saisie.
	// Suppr / Retour arrière SUPPRIMENT l'annotation sélectionnée. Le garde-fou
	// est ici différent de celui des lettres (keyboard-manager.js) :
	//     if (event.target.closest('input, .label-popup') || …) return;
	// « input » couvre nos champs texte et nos cases à cocher, mais PAS un
	// <textarea> — donc corriger une faute dans une paraphrase effaçait le
	// surlignage précédent, resté sélectionné.
	//
	// La seule accroche disponible est donc la classe .label-popup, portée par
	// le conteneur du formulaire : closest() la trouve depuis n'importe quel
	// champ. Elle vient avec sa mise en forme (position:absolute, left:-9999px,
	// padding:16px, pointeur en pseudo-éléments) qui expédierait le formulaire
	// hors écran : on la neutralise par une feuille de style à nous. Aucun
	// effet de bord ailleurs — focus-manager.js teste .selection-popup, que
	// notre conteneur satisfait déjà par son emplacement.
	FORM_CLASS: "label-popup annota-fields",

	_ensureFormStyles(doc) {
		try {
			if (!doc || typeof doc.getElementById !== "function") return;
			if (doc.getElementById("annota-form-style")) return;
			let st = doc.createElement("style");
			st.id = "annota-form-style";
			st.textContent = ".annota-fields{position:static !important;"
				+ "left:auto !important;top:auto !important;right:auto !important;"
				+ "bottom:auto !important;padding:0 !important;margin:0 !important;}"
				+ ".annota-fields::before,.annota-fields::after{"
				+ "content:none !important;display:none !important;}";
			let host = doc.head || doc.documentElement;
			if (host && host.appendChild) host.appendChild(st);
		}
		catch (e) {
			log("_ensureFormStyles: " + e);
		}
	},

	_shieldFromReaderShortcuts(el, type) {
		if (type === "text") return;      // déjà reconnu tel quel
		try { el.setAttribute("contenteditable", "true"); }
		catch (e) { /* ignore */ }
	},

	_renderSelectionForm({ doc, params, append }) {
		if (!doc || !append) return;
		let colors = this.colorsWithFields();
		if (!colors.length) return;
		let text = String((params && params.annotation && params.annotation.text) || "").trim();
		if (!text) return;

		// Le popup peut être re-rendu pendant la sélection, et l'on passe d'un
		// groupe à l'autre : les valeurs déjà tapées survivent aux deux.
		let values = (this._pendingFields && this._pendingFields.text === text)
			? Object.assign({}, this._pendingFields.values) : {};
		let current = (this._pendingFields && this._pendingFields.text === text
				&& this._pendingFields.color)
			? this._pendingFields.color : this.defaultFieldColor();

		// Pas de largeur imposée : le formulaire épouse le popup. Un min-width
		// débordait du cadre, les champs sortaient de la fenêtre.
		this._ensureFormStyles(doc);
		let wrap = doc.createElement("div");
		// Voir FORM_CLASS : c'est ce qui empêche Suppr d'effacer l'annotation.
		wrap.setAttribute("class", this.FORM_CLASS);
		wrap.style.cssText = "display:flex;flex-direction:column;gap:6px;"
			+ "width:100%;max-width:100%;box-sizing:border-box;padding:2px 0;";

		// Filet secondaire : arrête les écouteurs de PHASE REMONTANTE. Insuffisant
		// à lui seul contre le lecteur (voir _shieldFromReaderShortcuts), mais
		// utile face au reste de Zotero.
		for (let type of ["keydown", "keypress", "keyup"]) {
			wrap.addEventListener(type, e => e.stopPropagation());
		}

		// Style commun, aligné sur le thème du lecteur (couleurs héritées).
		const FIELD_CSS = "width:100%;max-width:100%;box-sizing:border-box;"
			+ "font:inherit;font-size:12px;line-height:1.3;padding:4px 6px;"
			+ "border:1px solid rgba(128,128,128,.45);border-radius:4px;"
			+ "background:rgba(128,128,128,.12);color:inherit;outline:none;";
		const LABEL_CSS = "font-size:11px;opacity:.65;";

		let header = doc.createElement("div");     // libellé de la couleur en cours
		header.style.cssText = "display:none;align-items:center;gap:5px;width:100%;"
			+ "font-size:11px;font-weight:600;letter-spacing:.01em;";
		let picker = doc.createElement("div");     // repli : nos propres pastilles
		picker.style.cssText = "display:none;align-items:center;gap:4px;"
			+ "flex-wrap:wrap;width:100%;";
		let body = doc.createElement("div");       // groupe de champs courant
		body.style.cssText = "display:flex;flex-direction:column;gap:6px;width:100%;";
		let hint = doc.createElement("div");
		hint.style.cssText = "display:flex;align-items:center;justify-content:center;"
			+ "gap:5px;font-size:10px;line-height:1.3;text-align:center;";
		wrap.appendChild(picker);
		wrap.appendChild(header);
		wrap.appendChild(body);
		wrap.appendChild(hint);

		const colorName = (hex) => {
			let c = this.COLORS.find(x => x.hex === hex);
			return c ? c.name : hex;
		};

		// Le pied du formulaire nomme la pastille à cliquer, et la montre : dans
		// une rangée de huit ronds, une couleur se reconnaît plus vite qu'elle
		// ne se lit. Il sert aussi à dire qu'une couleur n'a rien de configuré,
		// plutôt que de laisser un formulaire vide sans explication.
		const SWATCH_CSS = "width:9px;height:9px;flex:none;border-radius:2px;"
			+ "display:inline-block;border:1px solid rgba(128,128,128,.55);";

		// Le libellé nomme ce qu'on est en train de faire (« Objection »), quand
		// le pied nomme la pastille à cliquer (« Red ») : deux informations
		// différentes. Sans libellé, l'en-tête disparaît — le popup est étroit.
		const renderHeader = (hex) => {
			let label = this.labelForColor(hex);
			header.textContent = "";
			if (!label) { header.style.display = "none"; return; }
			header.style.display = "flex";
			let sw = doc.createElement("span");
			sw.style.cssText = SWATCH_CSS + "background:" + hex + ";";
			let txt = doc.createElement("span");
			txt.textContent = label;
			header.appendChild(sw);
			header.appendChild(txt);
		};

		const renderHint = (hex, configured) => {
			hint.textContent = "";
			let sw = doc.createElement("span");
			sw.style.cssText = SWATCH_CSS + "background:" + hex + ";";
			let msg = doc.createElement("span");
			msg.textContent = configured
				? this.t("form.click", { color: colorName(hex) })
				: this.t("form.none", { color: colorName(hex) });
			hint.style.opacity = configured ? "0.6" : "0.85";
			hint.appendChild(sw);
			hint.appendChild(msg);
		};

		// Mémorisé au fil de la frappe : la validation se fait ensuite en
		// cliquant une couleur dans le popup de Zotero.
		const sync = () => {
			let prev = this._pendingFields;
			if (prev && prev.text !== text && this._hasFilledValues(prev.values)) {
				this._pendingOlder = [prev].concat(this._pendingOlder).slice(0, 3);
			}
			this._pendingOlder = this._pendingOlder.filter(x => x.text !== text);
			this._pendingFields = { text, values, ts: Date.now(), color: current };
		};

		const renderGroup = (hex) => {
			current = hex;
			body.textContent = "";
			let fields = this.visibleFieldsFor(hex);
			for (let f of fields) {
				let row = doc.createElement("div");
				let lab = doc.createElement("label");
				lab.textContent = f.label;
				let el;

				if (f.type === "check") {
					// Case à cocher : libellé à droite, sur une seule ligne.
					row.style.cssText = "display:flex;align-items:center;gap:6px;width:100%;";
					el = doc.createElement("input");
					el.type = "checkbox";
					el.style.cssText = "margin:0;flex:none;";
					if (values[f.name]) el.checked = true;
					lab.style.cssText = "font-size:12px;opacity:.85;";
					row.appendChild(el);
					row.appendChild(lab);
				}
				else {
					row.style.cssText = "display:flex;flex-direction:column;gap:2px;width:100%;";
					lab.style.cssText = LABEL_CSS;
					if (f.type === "textarea") {
						el = doc.createElement("textarea");
						el.rows = 2;
						el.style.cssText = FIELD_CSS + "resize:vertical;min-height:38px;";
					}
					else if (f.type === "select") {
						el = doc.createElement("select");
						for (let o of [""].concat(f.options)) {
							let opt = doc.createElement("option");
							opt.value = o;
							opt.textContent = o || "—";
							el.appendChild(opt);
						}
						el.style.cssText = FIELD_CSS;
					}
					else {
						el = doc.createElement("input");
						el.type = "text";
						el.style.cssText = FIELD_CSS;
					}
					if (values[f.name] !== undefined) el.value = values[f.name];
					row.appendChild(lab);
					row.appendChild(el);
				}

				this._shieldFromReaderShortcuts(el, f.type);
				// Chaque champ écrit dans le tampon commun : ce qui est tapé pour
				// une couleur n'est pas perdu si l'on regarde une autre.
				let read = (f.type === "check")
					? () => (el.checked ? "true" : "")
					: () => String(el.value || "");
				let onEdit = () => { values[f.name] = read(); sync(); };
				el.addEventListener("input", onEdit);
				el.addEventListener("change", onEdit);
				body.appendChild(row);
			}
			renderHeader(hex);
			renderHint(hex, fields.length > 0);
			sync();
		};

		append(wrap);

		// Voie normale : le survol des pastilles de Zotero désigne la couleur.
		// Aucun clic supplémentaire — le geste reste « je survole, je tape, je
		// clique ». Le clic, lui, appartient à Zotero : il crée l'annotation.
		let btns = this.readerColorButtons(wrap);
		if (btns) {
			this.COLORS.forEach((c, i) => {
				let btn = btns[i];
				if (!btn) return;
				// Y compris les couleurs sans champ : le survol répond alors
				// « rien de configuré » au lieu de laisser le groupe précédent,
				// ce qui laissait croire que ces champs seraient enregistrés.
				let show = () => { if (current !== c.hex) renderGroup(c.hex); };
				btn.addEventListener("mouseenter", show);
				btn.addEventListener("focus", show);   // navigation au clavier
			});
			log("groupes de champs pilotés par les pastilles du lecteur");
		}
		else {
			// Repli : structure du popup non reconnue. Plutôt que de deviner,
			// on affiche nos propres pastilles.
			picker.style.display = "flex";
			let lab = doc.createElement("span");
			lab.textContent = this.t("form.fields");
			lab.style.cssText = "font-size:11px;opacity:.6;";
			picker.appendChild(lab);
			for (let c of colors) {
				let sw = doc.createElement("button");
				sw.type = "button";
				sw.title = c.name;
				sw.style.cssText = "width:14px;height:14px;padding:0;flex:none;"
					+ "border-radius:50%;border:1px solid rgba(128,128,128,.5);"
					+ "cursor:pointer;background:" + c.hex + ";";
				sw.addEventListener("click", (e) => {
					e.preventDefault();
					e.stopPropagation();
					renderGroup(c.hex);
				});
				picker.appendChild(sw);
			}
			log("pastilles du lecteur non reconnues : sélecteur de repli affiché");
		}

		renderGroup(current);
	},

	// ---- Menu contextuel des annotations du lecteur ----
	//
	// API officielle de Zotero (reader.js) : registerEventListener avec le type
	// « createAnnotationContextMenu ». Permet de viser UNE annotation précise
	// depuis le panneau latéral, plutôt que tout un document.
	// params.ids contient des CLÉS d'items (reader.js : annotation.key =
	// annotation.id), pas des identifiants numériques.

	_readerListener: null,

	registerReaderMenu() {
		try {
			if (!Zotero.Reader || !Zotero.Reader.registerEventListener) return;
			this._readerListener = (event) => {
				try {
					let { reader, params, append } = event;
					let keys = (params && params.ids) || [];
					if (!keys.length) return;
					append({
						label: keys.length > 1
							? Annota.t("menu.reader.many", { n: keys.length })
							: Annota.t("menu.reader.one"),
						onCommand: () => {
							Annota.runOnReaderAnnotations(reader, keys)
								.catch(e => log("runOnReaderAnnotations: " + e));
						}
					});
					if (AnnotaSpell && AnnotaSpell.available()) {
						append({
							label: Annota.t("menu.reader.spell"),
							onCommand: () => {
								Annota.spellReaderAnnotations(reader, keys)
									.catch(e => log("orthographe : " + e));
							}
						});
					}
					if (AnnotaChat) {
						append({
							label: Annota.t("menu.reader.ask"),
							onCommand: () => {
								AnnotaChat.quoteAnnotations(reader, keys)
									.catch(e => log("quoteAnnotations: " + e));
							}
						});
					}
				}
				catch (e) {
					log("createAnnotationContextMenu: " + e);
				}
			};
			Zotero.Reader.registerEventListener(
				"createAnnotationContextMenu", this._readerListener, "annota@equiriconi");
			log("Menu du lecteur enregistré");
		}
		catch (e) {
			log("registerReaderMenu: " + e);
		}
	},

	unregisterReaderMenu() {
		try {
			if (this._readerListener && Zotero.Reader
					&& Zotero.Reader.unregisterEventListener) {
				Zotero.Reader.unregisterEventListener(
					"createAnnotationContextMenu", this._readerListener);
			}
		}
		catch (e) { /* ignore */ }
		this._readerListener = null;
	},

	// Valeurs des champs d'une annotation écrite par Annota, pour les
	// réafficher dans sa carte du lecteur (card-fields.js).
	// Commentaire fait des seuls champs, selon la mise en page de la couleur.
	composeFields(entry, { text, ctx, comment, values }) {
		let vars = this.buildVars({ text, ctx, comment: comment || "", fields: values });
		vars.ai = "";
		return String(this.renderTemplate(this.effectiveTemplate(entry), vars) || "");
	},

	rememberFields(item, built, comment) {
		if (!AnnotaCardFields || !built || !built.values) return;
		if (!Object.keys(built.values).length) return;
		try { AnnotaCardFields.remember(item, built.values, built.refs, comment); }
		catch (e) { log("rememberFields: " + e); }
	},

	// ---- Orthographe et grammaire (spell.js) ----

	async spellSelection(window) {
		if (!AnnotaSpell) return;
		let items = [];
		try { items = window.ZoteroPane.getSelectedItems() || []; } catch (e) {}
		let targets = await AnnotaSpell.targetsFromSelection(items);
		await AnnotaSpell.review(window, targets);
	},

	async spellReaderAnnotations(reader, keys) {
		if (!AnnotaSpell) return;
		let att = await Zotero.Items.getAsync(reader.itemID);
		if (!att) return;
		let targets = [];
		for (let key of keys) {
			let it = await Zotero.Items.getByLibraryAndKeyAsync(att.libraryID, key);
			let t = AnnotaSpell.targetFromItem(it);
			if (t) targets.push(t);
		}
		await AnnotaSpell.review(Zotero.getMainWindow(), targets);
	},

	// Exécute le prompt sur les annotations visées dans le lecteur.
	// L'action étant explicite, elle écrase le commentaire existant : c'est ce
	// qui permet d'écrire sa paraphrase à la main puis de la faire mettre en
	// forme (mode « à la demande » + {{comment}}).
	async runOnReaderAnnotations(reader, keys, opts = {}) {
		let notReady = this.providerReadyError();
		if (notReady) {
			toast("Annota", notReady, "error");
			return;
		}
		let anns = [];
		try {
			let att = await Zotero.Items.getAsync(reader.itemID);
			if (!att) return;
			for (let key of keys) {
				let it = await Zotero.Items.getByLibraryAndKeyAsync(att.libraryID, key);
				if (it && it.isAnnotation && it.isAnnotation()) anns.push(it);
			}
		}
		catch (e) {
			log("runOnReaderAnnotations: résolution des clés : " + e);
			return;
		}
		if (!anns.length) return;
		return this.processAnnotations(anns, { overwrite: true, fields: opts.fields });
	},

	// ---- Menu contextuel (une entrée par fenêtre principale) ----

	_windows: new Map(),

	selectionIsRelevant(window) {
		try {
			let items = window.ZoteroPane.getSelectedItems();
			if (!items || !items.length) return false;
			return items.some(i =>
				(i.isAnnotation && i.isAnnotation())
				|| (i.isAttachment && i.isAttachment())
				|| (i.isNote && i.isNote())
				|| (i.isRegularItem && i.isRegularItem()));
		}
		catch (e) {
			return false;
		}
	},

	addToWindow(window) {
		try {
			if (this._windows.has(window)) return;
			let doc = window.document;
			let itemmenu = doc.getElementById("zotero-itemmenu");
			if (!itemmenu) return;

			let menu = doc.createXULElement("menu");
			menu.id = "annota-itemmenu";
			menu.setAttribute("label", "Annota");

			let popup = doc.createXULElement("menupopup");

			let missing = doc.createXULElement("menuitem");
			missing.setAttribute("label", this.t("menu.missing"));
			missing.addEventListener("command", () => {
				Annota.runBatch(window, { overwrite: false })
					.catch(e => log("runBatch: " + e));
			});
			popup.appendChild(missing);

			let all = doc.createXULElement("menuitem");
			all.setAttribute("label", this.t("menu.all"));
			all.addEventListener("command", () => {
				Annota.runBatch(window, { overwrite: true })
					.catch(e => log("runBatch: " + e));
			});
			popup.appendChild(all);

			// Reprise ciblée : ne touche que les annotations marquées en échec,
			// pour rattraper une coupure réseau ou un modèle indisponible sans
			// tout régénérer.
			let retry = doc.createXULElement("menuitem");
			retry.setAttribute("label", this.t("menu.retry"));
			retry.addEventListener("command", () => {
				Annota.runBatch(window, { failedOnly: true })
					.catch(e => log("runBatch: " + e));
			});
			popup.appendChild(retry);

			// Orthographe et grammaire : commentaires et notes de la sélection.
			if (AnnotaSpell && AnnotaSpell.available()) {
				popup.appendChild(doc.createXULElement("menuseparator"));
				let spell = doc.createXULElement("menuitem");
				spell.setAttribute("label", this.t("menu.spell"));
				spell.addEventListener("command", () => {
					Annota.spellSelection(window).catch(e => log("orthographe : " + e));
				});
				popup.appendChild(spell);
			}

			// Notes : surlignages glissés avec l'ancien gabarit, réduits à leur
			// citation (citelink.js).
			if (AnnotaCiteLink) {
				popup.appendChild(doc.createXULElement("menuseparator"));
				let entries = [
					["menu.reduce.selection", () => AnnotaCiteLink.reduce(window,
						AnnotaCiteLink.notesOfSelection(window))],
					["menu.reduce.library", async () => AnnotaCiteLink.reduce(window,
						await AnnotaCiteLink.notesOfLibrary(window.ZoteroPane.getSelectedLibraryID()))],
					["menu.reduce.undo", () => AnnotaCiteLink.undoLast(window)]
				];
				for (let [key, run] of entries) {
					let mi = doc.createXULElement("menuitem");
					mi.setAttribute("label", this.t(key));
					mi.addEventListener("command", () => {
						Promise.resolve().then(run).catch(e => log("réduction des notes : " + e));
					});
					popup.appendChild(mi);
				}
			}

			// Défilé des annotations sans champ, relance de l'IA sur des champs.
			if (AnnotaReview && AnnotaCardFields) {
				popup.appendChild(doc.createXULElement("menuseparator"));
				for (let [key, run] of [
					["menu.review", () => AnnotaReview.startReview(window, false)],
					["menu.refill", () => AnnotaReview.startRefill(window)],
					["menu.refill.undo", () => AnnotaReview.undoRefill(window)]
				]) {
					let mi = doc.createXULElement("menuitem");
					mi.setAttribute("label", this.t(key));
					mi.addEventListener("command", () => {
						Promise.resolve().then(run).catch(e => log("défilé : " + e));
					});
					popup.appendChild(mi);
				}
			}

			menu.appendChild(popup);
			itemmenu.appendChild(menu);

			// Menu Outils : le défilé sur toute la bibliothèque.
			let tools = doc.getElementById("menu_ToolsPopup");
			let toolsItem = null;
			if (tools && AnnotaReview && AnnotaCardFields) {
				toolsItem = doc.createXULElement("menuitem");
				toolsItem.id = "annota-tools-review";
				toolsItem.setAttribute("label", this.t("menu.review.lib"));
				toolsItem.addEventListener("command", () => {
					AnnotaReview.startReview(window, true).catch(e => log("défilé : " + e));
				});
				tools.appendChild(toolsItem);
			}

			// Masquer l'entrée quand la sélection ne peut porter aucune annotation.
			let onShowing = () => { menu.hidden = !Annota.selectionIsRelevant(window); };
			itemmenu.addEventListener("popupshowing", onShowing);

			let collToggle = null;
			try { collToggle = this.addCollectionToggle(window); }
			catch (e) { log("bouton replier les collections : " + e); }

			this._windows.set(window, { menu, itemmenu, onShowing, toolsItem, collToggle });
			log("Menu ajouté à la fenêtre");
		}
		catch (e) {
			log("addToWindow: " + e);
		}
	},

	// ---- Replier ou déplier toutes les collections ----
	//
	// Bouton à deux chevrons dans la barre au-dessus des collections. S'il y a
	// des collections ouvertes dans la bibliothèque en cours, il les replie
	// toutes (la bibliothèque reste ouverte) ; sinon, il déplie tout, comme
	// la touche « + » de Zotero.

	COLL_ICONS: {
		// Chevrons qui se rejoignent : replier.
		collapse: "M5 3.5 8 6.5 11 3.5M5 12.5 8 9.5 11 12.5",
		// Chevrons qui s'écartent : déplier.
		expand: "M5 6.5 8 3.5 11 6.5M5 9.5 8 12.5 11 9.5"
	},

	collIcon(kind) {
		let svg = "<svg xmlns='http://www.w3.org/2000/svg' width='16' height='16' viewBox='0 0 16 16'>"
			+ "<path d='" + this.COLL_ICONS[kind] + "' fill='none' stroke='context-fill'"
			+ " stroke-width='1.5' stroke-linecap='round' stroke-linejoin='round'/></svg>";
		return "url(\"data:image/svg+xml," + encodeURIComponent(svg) + "\")";
	},

	addCollectionToggle(window) {
		let doc = window.document;
		let bar = doc.getElementById("zotero-collections-toolbar");
		let add = doc.getElementById("zotero-tb-collection-add");
		if (!bar || doc.getElementById("annota-tb-collections-toggle")) return null;
		let b = doc.createXULElement("toolbarbutton");
		b.id = "annota-tb-collections-toggle";
		b.className = "zotero-tb-button";
		b.setAttribute("tabindex", "-1");
		b.style.setProperty("-moz-context-properties", "fill");
		b.style.setProperty("fill", "var(--fill-secondary)");
		let refresh = () => {
			let open = this.collectionsOpen(window);
			b.style.listStyleImage = this.collIcon(open ? "collapse" : "expand");
			let label = this.t(open ? "coll.collapse" : "coll.expand");
			b.setAttribute("tooltiptext", label);
			b.setAttribute("aria-label", label);
		};
		b.addEventListener("mouseenter", refresh);
		b.addEventListener("command", () => {
			this.toggleCollections(window).then(refresh, e => log("replier les collections : " + e));
		});
		if (add && add.nextSibling) bar.insertBefore(b, add.nextSibling);
		else bar.appendChild(b);
		refresh();
		return b;
	},

	// Arbre des collections et rang de la bibliothèque en cours.
	_collScope(window) {
		let tree = window.ZoteroPane && window.ZoteroPane.collectionsView;
		if (!tree || !tree._rowMap) return null;
		let libraryID = null;
		try {
			let r = tree.getRow(tree.selection.focused);
			libraryID = r && r.ref && r.ref.libraryID;
		}
		catch (e) {}
		if (!libraryID) libraryID = Zotero.Libraries.userLibraryID;
		let row = tree._rowMap["L" + libraryID];
		return row === undefined ? null : { tree, libraryID, row };
	},

	collectionsOpen(window) {
		let sc = this._collScope(window);
		if (!sc) return false;
		let { tree, libraryID, row } = sc;
		for (let i = row + 1; i < tree.rowCount; i++) {
			let r = tree.getRow(i);
			if (!r || !r.ref || r.ref.libraryID !== libraryID) break;
			if (tree.isContainer(i) && tree.isContainerOpen(i)) return true;
		}
		return false;
	},

	async toggleCollections(window) {
		let sc = this._collScope(window);
		if (!sc) return;
		let { tree, libraryID, row } = sc;
		if (!this.collectionsOpen(window)) {
			await tree.expandLibrary(libraryID, true);
			return;
		}
		// Comme collapseLibrary de Zotero, mais sans refermer la bibliothèque :
		// du bas vers le haut, pour que les rangs restent valables.
		let last = row;
		while (last + 1 < tree.rowCount) {
			let r = tree.getRow(last + 1);
			if (!r || !r.ref || r.ref.libraryID !== libraryID) break;
			last++;
		}
		let closed = [];
		for (let i = last; i > row; i--) {
			if (tree.isContainer(i) && tree.isContainerOpen(i)) {
				closed.push(tree.getRow(i).id);
				await tree._closeContainer(i);
			}
		}
		closed.forEach(id => { delete tree._containerState[id]; });
		tree.tree.invalidate();
		tree._saveOpenStates();
	},

	removeFromWindow(window) {
		let rec = this._windows.get(window);
		if (!rec) return;
		try { rec.itemmenu.removeEventListener("popupshowing", rec.onShowing); } catch (e) {}
		try { rec.menu.remove(); } catch (e) {}
		try { if (rec.toolsItem) rec.toolsItem.remove(); } catch (e) {}
		try { if (rec.collToggle) rec.collToggle.remove(); } catch (e) {}
		try { if (AnnotaReview) AnnotaReview.close(window); } catch (e) {}
		this._windows.delete(window);
	},

	removeFromAllWindows() {
		for (let window of Array.from(this._windows.keys())) {
			this.removeFromWindow(window);
		}
		this._windows.clear();
	},

	// Nettoie la sortie du modèle (retire d'éventuels blocs de code / espaces superflus).
	// Les modèles écrivent en Markdown même quand on le leur interdit. Le
	// commentaire d'une annotation Zotero n'en comprend rien : « **risque** »
	// s'affiche avec ses astérisques. On convertit donc vers les seules balises
	// que Zotero rend — <b>, <i>, <u> — plutôt que de compter sur la consigne.
	demarkdown(s) {
		// Code : les délimiteurs partent, le contenu reste.
		s = s.replace(/`([^`\n]+)`/g, "$1");
		// Gras avant italique : ** doit être consommé avant *.
		s = s.replace(/\*\*(?=\S)([\s\S]*?\S)\*\*/g, "<b>$1</b>");
		s = s.replace(/(^|[^\w])__(?=\S)([\s\S]*?\S)__(?![\w])/g, "$1<b>$2</b>");
		s = s.replace(/(^|[^*\w])\*(?=\S)([^*\n]*?\S)\*(?!\*)/g, "$1<i>$2</i>");
		// Souligné Markdown : bordé de non-mots, sinon « nom_de_champ » y passe.
		s = s.replace(/(^|[^\w_])_(?=\S)([^_\n]*?\S)_(?![\w_])/g, "$1<i>$2</i>");
		// Titres et puces : pas de balise équivalente, on garde le texte.
		s = s.replace(/^#{1,6}\s+/gm, "");
		s = s.replace(/^\s*[-*+]\s+/gm, "• ");
		return s;
	},

	// Une valeur entièrement enveloppée dans une balise : le modèle a mis en
	// forme un champ qui a déjà son propre format déclaré. On déshabille — la
	// mise en forme appartient aux réglages, pas à la réponse.
	unwrapWholeTag(v) {
		for (let i = 0; i < 2; i++) {
			let m = String(v).match(/^<(b|i|u)>([\s\S]*)<\/\1>$/);
			if (!m || m[2].includes("</" + m[1] + ">")) break;
			v = m[2].trim();
		}
		return v;
	},

	sanitize(raw) {
		let s = String(raw).trim();
		s = s.replace(/^```[a-zA-Z]*\s*/, "").replace(/\s*```$/, "");
		s = this.demarkdown(s);
		s = s.replace(/\n{3,}/g, "\n\n").trim();
		return s;
	}
};

// ---- Cycle de vie du plugin (Zotero 7) ----

// Discussion : défini par chat.js, chargé au démarrage. Reste nul si le
// chargement échoue — les annotations n'en dépendent pas.
var AnnotaChat = null;

// Textes de l'interface (i18n.js). Sans eux, Annota.t() rend la clé.
var AnnotaI18n = null;

// Orthographe et grammaire (spell.js, macOS) ; vérification pendant la
// frappe dans les notes et les commentaires (spell-live.js).
var AnnotaSpell = null;
var AnnotaSpellLive = null;

// Champs de la couleur dans la carte d'annotation du lecteur (card-fields.js).
var AnnotaCardFields = null;
// Lien d'une citation glissée dans une note vers son surlignage (citelink.js).
var AnnotaCiteLink = null;

// Défilé des annotations sans champ et relance de l'IA (review.js).
var AnnotaReview = null;
var annotaLangObserver = null;

function install() {}

async function startup({ id, version, rootURI }) {
	Annota.init({ id, version, rootURI });
	try { Services.scriptloader.loadSubScript(rootURI + "i18n.js"); }
	catch (e) { log("i18n.js : " + e); }
	Annota.registerNotifier();
	Annota.registerReaderMenu();
	Annota.registerSelectionForm();

	try {
		Services.scriptloader.loadSubScript(rootURI + "chat.js");
		AnnotaChat.register();
	}
	catch (e) {
		log("discussion indisponible : " + e);
		AnnotaChat = null;
	}
	try {
		Services.scriptloader.loadSubScript(rootURI + "citelink.js");
		AnnotaCiteLink.start();
	}
	catch (e) {
		log("lien citation → surlignage indisponible : " + e);
		AnnotaCiteLink = null;
	}
	try { Services.scriptloader.loadSubScript(rootURI + "review.js"); }
	catch (e) {
		log("défilé et relance indisponibles : " + e);
		AnnotaReview = null;
	}
	try { Services.scriptloader.loadSubScript(rootURI + "spell.js"); }
	catch (e) {
		log("orthographe indisponible : " + e);
		AnnotaSpell = null;
	}
	try {
		Services.scriptloader.loadSubScript(rootURI + "card-fields.js");
		AnnotaCardFields.register();
	}
	catch (e) {
		log("champs de carte indisponibles : " + e);
		AnnotaCardFields = null;
	}
	try {
		Services.scriptloader.loadSubScript(rootURI + "spell-live.js");
		if (AnnotaSpell && AnnotaSpell.available()) AnnotaSpellLive.start();
	}
	catch (e) {
		log("orthographe en direct indisponible : " + e);
		AnnotaSpellLive = null;
	}

	// Exposé pour le script du panneau de préférences (prompt par défaut, reset).
	Zotero.Annota = Annota;

	// Langue changée dans les réglages : menus et discussion suivent.
	try {
		annotaLangObserver = Zotero.Prefs.registerObserver("annota.uiLanguage",
			() => { if (Annota) Annota.relocalize(); });
	}
	catch (e) { log("observateur de langue : " + e); }

	// L'identifiant du panneau sert au bouton « réglages » de la discussion.
	Promise.resolve(Zotero.PreferencePanes.register({
		pluginID: "annota@equiriconi",
		src: rootURI + "preferences.xhtml",
		scripts: [rootURI + "preferences.js"],
		stylesheets: [rootURI + "preferences.css"],
		label: "Annota"
	})).then(id => { if (Annota) Annota.prefPaneID = id; })
		.catch(e => log("PreferencePanes.register: " + e));

	// Fenêtres déjà ouvertes au moment de l'activation du plugin.
	for (let window of Zotero.getMainWindows()) {
		Annota.addToWindow(window);
		if (AnnotaChat) {
			try { AnnotaChat.addToWindow(window); }
			catch (e) { log("discussion, fenêtre : " + e); }
		}
	}

	log("Started (v" + version + ")");
}

function onMainWindowLoad({ window }) {
	if (Annota) Annota.addToWindow(window);
	if (AnnotaChat) {
		try { AnnotaChat.addToWindow(window); }
		catch (e) { log("discussion, fenêtre : " + e); }
	}
}

function onMainWindowUnload({ window }) {
	// Indispensable : conserver une référence à une fenêtre fermée fuirait.
	if (Annota) Annota.removeFromWindow(window);
	if (AnnotaChat) {
		try { AnnotaChat.removeFromWindow(window); } catch (e) {}
	}
}

function shutdown() {
	AnnotaReview = null;
	if (AnnotaCardFields) {
		try { AnnotaCardFields.unregister(); } catch (e) {}
	}
	AnnotaCardFields = null;
	if (AnnotaCiteLink) {
		try { AnnotaCiteLink.stop(); } catch (e) {}
	}
	AnnotaCiteLink = null;
	if (AnnotaSpellLive) {
		try { AnnotaSpellLive.stop(); } catch (e) {}
	}
	AnnotaSpellLive = null;
	if (annotaLangObserver) {
		try { Zotero.Prefs.unregisterObserver(annotaLangObserver); } catch (e) {}
		annotaLangObserver = null;
	}
	if (AnnotaChat) {
		try { AnnotaChat.unregister(); } catch (e) {}
	}
	AnnotaChat = null;
	if (Annota) {
		Annota.unregisterNotifier();
		Annota.unregisterReaderMenu();
		Annota.unregisterSelectionForm();
		Annota.removeFromAllWindows();
	}
	try { delete Zotero.Annota; } catch (e) {}
	Annota = undefined;
}

function uninstall() {}
