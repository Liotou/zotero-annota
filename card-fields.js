/* eslint-disable no-undef */
// Annota — champs de la couleur dans la carte d'annotation de la barre
// latérale du lecteur, à la place du champ unique « Ajouter un commentaire ».
//
// Le même formulaire s'affiche dans la petite fenêtre qui s'ouvre au clic
// sur un surlignage du PDF quand la barre latérale est fermée.
//
// Accroche : l'en-tête de la carte (point d'extension officiel
// « renderSidebarAnnotationHeader » du lecteur). Depuis l'élément accroché,
// on remonte à la carte (.preview) et l'on place le formulaire après le
// passage (.text), en masquant le commentaire natif (.comment), que Zotero
// n'affiche que si la carte est sélectionnée ou commentée : le formulaire
// suit la même règle. Un MutationObserver remet les choses en place quand le
// lecteur redessine la carte sans rappeler l'accroche (changement de
// sélection).
//
// Les valeurs des champs ne se déduisent pas toujours du commentaire (un
// champ vide disparaît de la mise en page). Annota les mémorise donc pour
// chaque annotation qu'il écrit (annota-fields.json, dossier de données de
// Zotero) ; pour un commentaire plus ancien, elles sont relues ligne par
// ligne d'après le format de chaque champ. Un commentaire qui ne s'y prête
// pas (écrit à la main, mise en page personnalisée inconnue) garde le champ
// natif de Zotero : rien n'est réécrit sans être compris.

var AnnotaCardFields = {
	_listener: null,
	_store: null,
	_loading: null,
	_saveTimer: null,

	// ---- Mémoire des valeurs ----

	file() {
		let dir;
		try { dir = Zotero.DataDirectory.dir; } catch (e) {}
		if (!dir) dir = Zotero.getTempDirectory().path;
		return PathUtils.join(dir, "annota-fields.json");
	},

	load() {
		if (this._store) return Promise.resolve(this._store);
		if (this._loading) return this._loading;
		this._loading = (async () => {
			let data = {};
			try {
				if (await IOUtils.exists(this.file())) {
					let j = await IOUtils.readJSON(this.file());
					if (j && j.annotations && typeof j.annotations === "object") data = j.annotations;
				}
			}
			catch (e) { log("champs de carte : mémoire illisible, ignorée : " + e); }
			this._store = data;
			return data;
		})();
		return this._loading;
	},

	persist() {
		if (this._saveTimer) clearTimeout(this._saveTimer);
		this._saveTimer = setTimeout(() => {
			this._saveTimer = null;
			IOUtils.writeJSON(this.file(), { version: 1, annotations: this._store || {} },
				{ tmpPath: this.file() + ".tmp" }).catch(e => log("champs de carte : " + e));
		}, 1000);
	},

	keyOf(libraryID, key) {
		return libraryID + "/" + key;
	},

	// Appelé après chaque écriture d'un commentaire par Annota.
	// Appelé AVANT l'enregistrement : la carte est redessinée pendant saveTx,
	// et doit alors trouver ce commentaire en mémoire.
	remember(item, values, references, comment) {
		if (!item || !values) return;
		let put = store => {
			store[this.keyOf(item.libraryID, item.key)] = {
				color: item.annotationColor, values, references: references || "", comment: comment || ""
			};
			this.persist();
		};
		if (this._store) { put(this._store); return; }
		this.load().then(put).catch(e => log("champs de carte : " + e));
	},

	// ---- Valeurs d'une annotation ----

	// Valeur brute d'une ligne de mise en page par défaut, selon le format.
	unwrap(line, format) {
		let patterns = {
			bold: /^<b>([\s\S]*)<\/b>$/,
			italic: /^<i>([\s\S]*)<\/i>$/,
			bolditalic: /^<b><i>([\s\S]*)<\/i><\/b>$/,
			underline: /^<u>([\s\S]*)<\/u>$/
		};
		if (patterns[format]) {
			let m = line.match(patterns[format]);
			return m ? m[1] : null;
		}
		// Format « plain » : une ligne qui n'est pas entièrement enveloppée.
		return /^<(b|i|u)>[\s\S]*<\/\1>$/.test(line) ? null : line;
	},

	// Relit un commentaire écrit avec la mise en page par défaut (une ligne
	// par champ non vide, dans l'ordre). Une valeur peut s'étendre sur
	// plusieurs lignes (retour à la ligne tapé dans le champ) : on préfère
	// toujours une ligne par champ, et l'on n'élargit qu'à défaut. null si les
	// lignes ne s'y prêtent pas.
	parse(schema, comment) {
		let lines = String(comment || "").split("\n").map(l => l.trim());
		let n = lines.length;
		let values = {};
		for (let f of schema) values[f.name] = "";
		let failed = new Set();
		let match = (i, j) => {
			while (i < n && !lines[i]) i++;
			if (i >= n) return true;
			if (failed.has(i + "/" + j)) return false;
			for (let k = j; k < schema.length; k++) {
				for (let e = i + 1; e <= n; e++) {
					if (!lines[e - 1]) continue;
					let v = this.unwrap(lines.slice(i, e).join("\n"), schema[k].format);
					if (v === null || !match(e, k + 1)) continue;
					values[schema[k].name] = schema[k].type === "check"
						? (/^(true|yes|oui|1|x|✓)$/i.test(v) ? "true" : "") : v;
					return true;
				}
			}
			failed.add(i + "/" + j);
			return false;
		};
		return match(0, 0) ? values : null;
	},

	// { values, references } ou null (commentaire non structuré).
	resolve(entry, schema, libraryID, annotation) {
		let comment = String(annotation.comment || "");
		let mem = this._store && this._store[this.keyOf(libraryID, annotation.id)];
		if (mem && mem.comment === comment && mem.color === annotation.color) {
			return { values: Object.assign({}, mem.values), references: mem.references || "" };
		}
		// Texte d'attente d'Annota (« ⏳ Generating… ») : ce n'est la valeur
		// d'aucun champ, les champs restent vides le temps de la génération.
		if (!comment.trim() || /^\u23f3/.test(comment.trim())) {
			let values = {};
			for (let f of schema) values[f.name] = "";
			return { values, references: "" };
		}
		// Mise en page personnalisée : on ne devine pas.
		if (String(entry.template || "").trim()) return null;
		let values = this.parse(schema, comment);
		return values ? { values, references: "" } : null;
	},

	// Valeurs actuelles des champs d'une annotation, ou null (commentaire libre).
	valuesOf(item) {
		let cfg = this.entryFor(Annota.keyForItem(item));
		if (!cfg) return null;
		let r = this.resolve(cfg.entry, cfg.schema, item.libraryID, {
			id: item.key, color: item.annotationColor, comment: item.annotationComment
		});
		return r ? r.values : null;
	},

	// La carte s'applique-t-elle à cette couleur ? Il faut des champs à
	// saisir, et un commentaire construit à partir d'eux (pas de {{ai}}).
	entryFor(color) {
		let entry = Annota.getColorEntry(color);
		if (!entry || Annota.entryNeedsAI(entry)) return null;
		let schema = Annota.parseFieldSchema(entry.fields);
		if (!schema.some(f => f.type !== "ai")) return null;
		return { entry, schema };
	},

	// ---- Accroche ----

	register() {
		if (!Zotero.Reader || !Zotero.Reader.registerEventListener) return;
		this.load().catch(() => {});
		this._listener = (event) => {
			try { this.onHeader(event); }
			catch (e) { log("champs de carte : " + e); }
		};
		Zotero.Reader.registerEventListener("renderSidebarAnnotationHeader",
			this._listener, "annota@equiriconi");
		// Fenêtre qui s'ouvre au clic sur un surlignage du PDF (barre latérale
		// fermée) : pas de point d'extension, on la guette dans le document
		// de chaque lecteur, ouvert maintenant ou plus tard.
		this._toolbarListener = (event) => {
			try { this.watchPopups(event.reader); }
			catch (e) { log("champs de carte : " + e); }
		};
		Zotero.Reader.registerEventListener("renderToolbar",
			this._toolbarListener, "annota@equiriconi");
		for (let r of Zotero.Reader._readers || []) {
			try { this.watchPopups(r); }
			catch (e) {}
		}
	},

	unregister() {
		try {
			if (this._listener && Zotero.Reader && Zotero.Reader.unregisterEventListener) {
				Zotero.Reader.unregisterEventListener("renderSidebarAnnotationHeader", this._listener);
			}
			if (this._toolbarListener && Zotero.Reader && Zotero.Reader.unregisterEventListener) {
				Zotero.Reader.unregisterEventListener("renderToolbar", this._toolbarListener);
			}
		}
		catch (e) {}
		this._listener = null;
		this._toolbarListener = null;
		for (let obs of this._popupWatchers || []) {
			try { obs.disconnect(); } catch (e) {}
		}
		this._popupWatchers = [];
		// Cartes déjà transformées : on rend le champ natif.
		for (let r of (Zotero.Reader && Zotero.Reader._readers) || []) {
			try {
				let doc = r._iframeWindow && r._iframeWindow.document;
				if (!doc) continue;
				for (let form of doc.querySelectorAll(".annota-card-form")) {
					let card = form.closest(".preview");
					if (card && card._annotaObserver) card._annotaObserver.disconnect();
					if (card) card._annotaObserver = card._annotaCtx = null;
					let popup = card && card.closest(".annotation-popup");
					if (popup) popup.style.removeProperty("width");
					let native = card && card.querySelector(":scope > .comment");
					if (native) native.style.removeProperty("display");
					form.remove();
				}
				for (let hook of doc.querySelectorAll(".annota-card-hook")) hook.remove();
				doc._annotaPopupWatch = null;
			}
			catch (e) {}
		}
	},

	onHeader({ reader, doc, params, append }) {
		if (getPref("cardFields", true) === false) return;
		let annotation = params && params.annotation;
		if (!annotation || !reader || !doc || !append) return;
		if (!["highlight", "underline", "image"].includes(annotation.type)) return;
		// Le document de l'évènement arrive sans vue Xray (wrappedJSObject) :
		// la page ne lirait pas les objets transmis par le plugin (options
		// de MutationObserver.observe, notamment). On reprend la vue Xray.
		try { doc = Components.utils.unwaiveXrays(doc); }
		catch (e) { /* déjà une vue Xray */ }
		// Élément accroché à l'en-tête : il situe la carte dans le document et
		// porte le bouton « Compléter avec l'IA » (masqué si la couleur
		// n'appelle pas le modèle).
		this.injectStyle(doc);
		let mark = doc.createElement("span");
		mark.className = "annota-card-hook";
		mark.style.display = "none";
		mark.appendChild(this.aiButton(doc));
		append(mark);
		let card = mark.closest(".preview");
		if (!card) return;
		// En tête des sections ajoutées par les plugins : avant le bouton de
		// traduction, juste après l'auteur.
		let section = mark.parentElement;
		let host = section && section.parentElement;
		if (host && host.firstChild !== section) host.insertBefore(section, host.firstChild);
		card._annotaCtx = { reader, annotation };
		card._annotaHook = mark;
		if (!card._annotaObserver) {
			let obs = new doc.defaultView.MutationObserver(() => {
				if (card._annotaBusy) return;
				this.ensure(card).catch(e => log("champs de carte : " + e));
			});
			obs.observe(card, { childList: true });
			card._annotaObserver = obs;
		}
		this.ensure(card).catch(e => log("champs de carte : " + e));
	},

	// ---- Fenêtre d'annotation du PDF ----
	//
	// Au clic sur un surlignage, barre latérale fermée, le lecteur ouvre une
	// petite fenêtre (.annotation-popup) qui reprend la carte : en-tête,
	// commentaire (.comment), marqueurs. Même structure que dans la barre
	// latérale : le formulaire s'y place de la même façon. L'annotation est
	// relue dans l'état du lecteur à chaque passage, la fenêtre étant
	// redessinée à chaque modification.

	_popupWatchers: [],

	watchPopups(reader) {
		let win = reader && reader._iframeWindow;
		let doc = win && win.document;
		if (!doc || !doc.documentElement || doc._annotaPopupWatch) return;
		try { doc = Components.utils.unwaiveXrays(doc); }
		catch (e) { /* déjà une vue Xray */ }
		if (doc._annotaPopupWatch) return;
		let scan = () => {
			for (let card of doc.querySelectorAll(".annotation-popup > .preview")) {
				if (!card._annotaCtx) this.initPopup(reader, card);
			}
		};
		let obs = new doc.defaultView.MutationObserver(() => {
			try { scan(); }
			catch (e) { log("champs de carte : " + e); }
		});
		obs.observe(doc.documentElement, { childList: true, subtree: true });
		doc._annotaPopupWatch = obs;
		this._popupWatchers.push(obs);
		scan();
	},

	// Annotation de la fenêtre, copiée de l'état du lecteur (vue principale,
	// puis seconde vue en écran partagé, dans l'ordre des fenêtres).
	popupAnnotation(reader, card) {
		let ir = Annota._waive(reader._internalReader);
		let st = ir && ir._state;
		if (!st) return null;
		let ids = [];
		for (let k of ["primaryViewAnnotationPopup", "secondaryViewAnnotationPopup"]) {
			let p = st[k];
			if (p && p.annotation && p.annotation.id) ids.push(p.annotation.id);
		}
		if (!ids.length) return null;
		let all = [...card.ownerDocument.querySelectorAll(".annotation-popup > .preview")];
		let id = ids[Math.max(0, Math.min(ids.length - 1, all.indexOf(card)))];
		let list = st.annotations;
		for (let i = 0; list && i < list.length; i++) {
			let a = list[i];
			if (a && a.id === id) {
				return {
					id: a.id, type: a.type, color: a.color,
					comment: String(a.comment || ""), readOnly: !!a.readOnly
				};
			}
		}
		return null;
	},

	initPopup(reader, card) {
		if (getPref("cardFields", true) === false) return;
		let first = this.popupAnnotation(reader, card);
		if (!first || !["highlight", "underline", "image"].includes(first.type)) return;
		this.injectStyle(card.ownerDocument);
		let self = this;
		card._annotaPopup = true;
		card._annotaCtx = {
			reader,
			// Toujours l'état courant : la fenêtre suit les enregistrements.
			get annotation() {
				first = self.popupAnnotation(reader, card) || first;
				return first;
			}
		};
		// Le lecteur ne remplace pas la fenêtre quand le commentaire change ou
		// qu'on passe à une autre annotation : il en modifie l'intérieur (texte
		// et identifiant de l'éditeur). On observe donc tout, sauf ce que le
		// formulaire change lui-même.
		let obs = new card.ownerDocument.defaultView.MutationObserver((muts) => {
			if (card._annotaBusy || !card.isConnected) return;
			let form = card.querySelector(":scope > .annota-card-form");
			let native = card.querySelector(":scope > .comment");
			let ours = m => (form && form.contains(m.target))
				|| (m.type === "attributes" && m.target === native)
				|| (m.type === "childList" && m.target === card
					&& [...m.addedNodes, ...m.removedNodes].every(n =>
						n.classList && n.classList.contains("annota-card-form")));
			if ([...muts].every(ours)) return;
			this.ensure(card).catch(e => log("champs de carte : " + e));
		});
		obs.observe(card, {
			childList: true, subtree: true, characterData: true,
			attributes: true, attributeFilter: ["id", "style"]
		});
		card._annotaObserver = obs;
		this.ensure(card).catch(e => log("champs de carte : " + e));
	},

	// Place, met à jour ou retire le formulaire de la carte.
	async ensure(card) {
		let { reader, annotation } = card._annotaCtx || {};
		if (!annotation) return;
		let doc = card.ownerDocument;
		let form = card.querySelector(":scope > .annota-card-form");
		let native = card.querySelector(":scope > .comment");
		let cfg = ["highlight", "underline", "image"].includes(annotation.type)
			? this.entryFor(Annota.colorKey(annotation.color, annotation.type)) : null;
		let att = Zotero.Items.get(reader.itemID);
		if (!this._store) await this.load();
		let resolved = cfg && att ? this.resolve(cfg.entry, cfg.schema, att.libraryID, annotation) : null;

		// Bouton de l'en-tête : visible même carte repliée, dès que la couleur
		// a des champs que le modèle peut remplir.
		let canFill = !!(cfg && resolved && !annotation.readOnly && Annota.entryUsesProvider(cfg.entry));
		let hook = card._annotaHook;
		if (hook) hook.style.display = canFill ? "inline-flex" : "none";

		// La fenêtre du PDF passe d'une annotation à l'autre : un formulaire ne
		// sert que la sienne. Ce qui y restait à enregistrer l'est d'abord.
		if (form && form._annotaID !== annotation.id) {
			this.flush(card, form);
			card._annotaBusy = true;
			form.remove();
			card._annotaBusy = false;
			form = null;
		}

		// Zotero n'affiche le commentaire que pour une carte sélectionnée ou
		// commentée : sans lui, pas de formulaire non plus.
		if (!cfg || !resolved || !native || annotation.readOnly) {
			card._annotaBusy = true;
			if (form) form.remove();
			if (native) native.style.removeProperty("display");
			let popup = card._annotaPopup && card.closest(".annotation-popup");
			if (popup) popup.style.removeProperty("width");
			card._annotaBusy = false;
			return;
		}

		card._annotaBusy = true;
		try {
			if (!form || form._annotaColor !== annotation.color) {
				if (form) form.remove();
				form = this.build(doc, card, cfg);
				form._annotaColor = annotation.color;
				form._annotaID = annotation.id;
				// Fenêtre du PDF : son en-tête n'accueille pas de plugin, le
				// bouton qui remplit tous les champs vides va au pied.
				if (card._annotaPopup) {
					form._popupAI = this.aiButton(doc);
					form._status.parentNode.appendChild(form._popupAI);
				}
			}
			if (form._popupAI) form._popupAI.style.display = canFill ? "" : "none";
			// 240 px d'origine : trop étroit pour des champs de saisie.
			let popup = card._annotaPopup && card.closest(".annotation-popup");
			if (popup) popup.style.width = "320px";
			// Toujours juste avant le commentaire natif, qui reste masqué.
			if (form.nextSibling !== native) card.insertBefore(form, native);
			if (native.style.display !== "none") native.style.display = "none";
			// Pas de réécriture sous les doigts : un champ retouché garde ce qui
			// y est tapé ; les autres suivent le commentaire.
			this.fill(form, resolved, form._dirty || form.contains(doc.activeElement));
			form._annotaRefs = resolved.references;
		}
		finally {
			card._annotaBusy = false;
		}
	},

	// ---- Formulaire ----

	// La marge est imposée (!important) : la règle qui neutralise .label-popup
	// (Annota._ensureFormStyles) remet sinon padding et margin à zéro.
	CSS: ".annota-card-form{display:flex;flex-direction:column;gap:6px;"
		+ "box-sizing:border-box;width:100%;}"
		+ ".annota-fields.annota-card-form{padding:4px 10px 8px !important;}"
		+ ".annota-card-form .annota-card-label{font-size:11px;opacity:.6;margin-bottom:1px;}"
		+ ".annota-card-form .annota-card-input{width:100%;max-width:100%;box-sizing:border-box;"
		+ "font:inherit;font-size:12px;line-height:1.35;padding:3px 6px;margin:0;color:inherit;"
		+ "border:1px solid rgba(128,128,128,.35);border-radius:4px;background:rgba(128,128,128,.08);"
		+ "outline:none;resize:none;overflow:hidden;min-height:calc(1.35em + 8px);}"
		+ ".annota-card-form .annota-card-input:focus{border-color:rgba(128,128,128,.7);"
		+ "background:transparent;}"
		+ ".annota-card-form .annota-card-check{display:flex;align-items:center;gap:6px;font-size:12px;}"
		+ ".annota-card-form .annota-card-ai{font-size:12px;line-height:1.35;opacity:.75;}"
		+ ".annota-card-form .annota-card-foot{display:flex;align-items:center;justify-content:space-between;"
		+ "gap:6px;min-height:16px;}"
		+ ".annota-card-form .annota-card-status{font-size:10.5px;opacity:.55;}"
		+ ".annota-card-hook{align-items:center;}"
		+ ".annota-card-ai-btn{appearance:none;display:inline-flex;align-items:center;justify-content:center;"
		+ "width:22px;height:22px;margin:0;padding:0;border:0;border-radius:5px;background:transparent;"
		+ "color:inherit;opacity:.7;cursor:pointer;}"
		+ ".annota-card-ai-btn:hover{opacity:1;background:rgba(128,128,128,.18);}"
		+ ".annota-card-ai-btn[disabled]{cursor:default;}"
		+ ".annota-card-ai-btn.annota-busy svg{animation:annota-ai-pulse 1s ease-in-out infinite;}"
		+ ".annota-card-form .annota-card-labrow{display:flex;align-items:center;justify-content:space-between;"
		+ "gap:4px;margin-bottom:1px;}"
		+ ".annota-card-form .annota-card-labrow .annota-card-label{margin-bottom:0;}"
		+ ".annota-card-ai-btn.annota-card-ai-mini{width:18px;height:18px;border-radius:4px;opacity:.45;}"
		+ ".annota-card-ai-btn.annota-card-ai-mini:hover{opacity:1;}"
		+ ".annota-card-check .annota-card-ai-mini{margin-left:auto;}"
		+ "@keyframes annota-ai-pulse{0%,100%{opacity:.35;}50%{opacity:1;}}",

	injectStyle(doc) {
		Annota._ensureFormStyles(doc);
		if (doc.getElementById("annota-card-style")) return;
		let st = doc.createElement("style");
		st.id = "annota-card-style";
		st.textContent = this.CSS;
		(doc.head || doc.documentElement).appendChild(st);
	},

	build(doc, card, cfg) {
		this.injectStyle(doc);
		let form = doc.createElement("div");
		// label-popup : le lecteur n'efface pas l'annotation sélectionnée quand
		// on corrige un champ avec Suppr (voir Annota.FORM_CLASS).
		form.className = Annota.FORM_CLASS + " annota-card-form";
		form._fields = {};
		form._schema = cfg.schema;
		// Champs que le modèle sait remplir : chacun a son propre bouton IA,
		// qui le (re)demande seul ; celui de l'en-tête remplit tous les vides.
		let fillable = Annota.aiFillableFields(cfg.entry);

		// La carte réagit aux clics (sélection) et au glisser : le formulaire
		// garde les siens pour lui, mais laisse la carte se sélectionner.
		for (let type of ["keydown", "keypress", "keyup"]) {
			form.addEventListener(type, e => e.stopPropagation());
		}
		form.addEventListener("dragstart", e => { e.stopPropagation(); e.preventDefault(); });
		form.addEventListener("dblclick", e => e.stopPropagation());

		for (let f of cfg.schema) {
			if (f.type === "ai") {
				let p = doc.createElement("div");
				p.className = "annota-card-ai";
				p.title = f.label;
				form.appendChild(p);
				form._fields[f.name] = { f, el: p, ai: true };
				continue;
			}
			let row = doc.createElement("div");
			let el;
			if (f.type === "check") {
				row.className = "annota-card-check";
				el = doc.createElement("input");
				el.type = "checkbox";
				el.style.margin = "0";
				let lab = doc.createElement("span");
				lab.textContent = f.label;
				row.appendChild(el);
				row.appendChild(lab);
				if (fillable.includes(f.name)) row.appendChild(this.aiButton(doc, [f.name], f.label));
			}
			else {
				let lab = doc.createElement("div");
				lab.className = "annota-card-label";
				lab.textContent = f.label;
				if (fillable.includes(f.name)) {
					let head = doc.createElement("div");
					head.className = "annota-card-labrow";
					head.appendChild(lab);
					head.appendChild(this.aiButton(doc, [f.name], f.label));
					row.appendChild(head);
				}
				else row.appendChild(lab);
				if (f.type === "select") {
					el = doc.createElement("select");
					for (let o of [""].concat(f.options)) {
						let opt = doc.createElement("option");
						opt.value = o;
						opt.textContent = o || "—";
						el.appendChild(opt);
					}
				}
				else {
					// Zone de texte pour tous : elle s'agrandit avec le contenu et
					// passe à la ligne, ce que la barre latérale étroite exige.
					el = doc.createElement("textarea");
					el.rows = 1;
					el.addEventListener("input", () => this.grow(el));
					if (f.type === "text") {
						el.addEventListener("keydown", e => { if (e.key === "Enter") e.preventDefault(); });
					}
				}
				el.className = "annota-card-input";
				row.appendChild(el);
			}
			// « content » : la liste des annotations ne vole pas les flèches.
			el.classList.add("content");
			Annota._shieldFromReaderShortcuts(el, f.type === "text" ? "textarea" : f.type);
			el.setAttribute("aria-label", f.label);
			let onEdit = () => {
				form._dirty = true;
				this.schedule(card, form, 700);
			};
			el.addEventListener("input", onEdit);
			el.addEventListener("change", onEdit);
			el.addEventListener("blur", () => { if (form._dirty) this.schedule(card, form, 0); });
			form._fields[f.name] = { f, el };
			form.appendChild(row);
		}

		let foot = doc.createElement("div");
		foot.className = "annota-card-foot";
		let status = doc.createElement("span");
		status.className = "annota-card-status";
		foot.appendChild(status);
		form._status = status;
		form.appendChild(foot);
		return form;
	},

	// Petit bouton à icône de l'en-tête de la carte, à côté de « … » : il
	// remplit tous les champs vides. Avec « only », le même bouton en plus
	// petit, à côté d'un champ : il redemande ce champ seul, même rempli.
	aiButton(doc, only, label) {
		let b = doc.createElement("button");
		b.type = "button";
		b.className = "annota-card-ai-btn" + (only ? " annota-card-ai-mini" : "");
		let name = only ? Annota.t("card.fill.one", { field: label || only[0] }) : Annota.t("card.fill");
		b.title = name + " · " + Annota.t(only ? "card.fill.one.title" : "card.fill.title");
		b.setAttribute("aria-label", name);
		let NS = "http://www.w3.org/2000/svg";
		let svg = doc.createElementNS(NS, "svg");
		svg.setAttribute("width", only ? "13" : "16");
		svg.setAttribute("height", only ? "13" : "16");
		svg.setAttribute("viewBox", "0 0 16 16");
		svg.setAttribute("fill", "none");
		// Deux étincelles : la grande à quatre branches, la petite en haut.
		for (let d of ["M6.5 2.5 L7.6 6.4 L11.5 7.5 L7.6 8.6 L6.5 12.5 L5.4 8.6 L1.5 7.5 L5.4 6.4 Z",
			"M12.5 1.5 L13 3 L14.5 3.5 L13 4 L12.5 5.5 L12 4 L10.5 3.5 L12 3 Z",
			"M12 10 L12.4 11.1 L13.5 11.5 L12.4 11.9 L12 13 L11.6 11.9 L10.5 11.5 L11.6 11.1 Z"]) {
			let p = doc.createElementNS(NS, "path");
			p.setAttribute("d", d);
			p.setAttribute("fill", "currentColor");
			svg.appendChild(p);
		}
		b.appendChild(svg);
		// L'en-tête sélectionne la carte et se glisse : le bouton garde ses
		// clics pour lui.
		for (let type of ["mousedown", "pointerdown", "dragstart"]) {
			b.addEventListener(type, e => e.stopPropagation());
		}
		b.addEventListener("click", (e) => {
			e.preventDefault();
			e.stopPropagation();
			let card = b.closest(".preview");
			if (!card || b.disabled) return;
			this.fillWithAI(card, b, only).catch(err => log("champs de carte : " + err));
		});
		return b;
	},

	grow(el) {
		if (el.tagName !== "TEXTAREA") return;
		el.style.height = "auto";
		let h = el.scrollHeight;
		if (h > 0) {
			el.style.height = h + "px";
			return;
		}
		// Carte dessinée avant d'être affichée (ouverture d'une référence) :
		// la hauteur mesurée vaut zéro et le champ restait écrasé jusqu'au
		// premier clic. On garde la hauteur naturelle et on recalcule dès que
		// le champ prend sa taille.
		el.style.height = "";
		this.growWhenShown(el);
	},

	growWhenShown(el) {
		if (el._annotaSizeWatch) return;
		let w = el.ownerDocument && el.ownerDocument.defaultView;
		if (!w || typeof w.ResizeObserver !== "function") return;
		let ro = new w.ResizeObserver(() => {
			if (!el.isConnected) { ro.disconnect(); el._annotaSizeWatch = null; return; }
			if (el.scrollHeight > 0) {
				ro.disconnect();
				el._annotaSizeWatch = null;
				this.grow(el);
			}
		});
		el._annotaSizeWatch = ro;
		ro.observe(el);
	},

	// Valeur d'un champ pour la saisie : sans balises ni entités.
	plain(raw) {
		return String(raw || "").replace(/<br\s*\/?>/gi, "\n").replace(/<[^>]+>/g, "")
			.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, "\"")
			.replace(/&#39;|&apos;/g, "'").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&");
	},

	// keep : saisie en cours, les champs retouchés ne sont pas remplacés.
	fill(form, resolved, keep) {
		let before = form._raw || {};
		let raw = Object.assign({}, resolved.values);
		form._raw = raw;
		for (let name of Object.keys(form._fields)) {
			let { f, el, ai } = form._fields[name];
			let v = resolved.values[name] || "";
			if (keep && !ai) {
				let shown = f.type === "check" ? (el.checked ? "true" : "") : String(el.value || "").trim();
				let old = f.type === "check" ? (before[name] ? "true" : "") : this.plain(before[name]).trim();
				if (shown !== old) { raw[name] = before[name] || ""; continue; }
				// Même valeur : ne pas toucher au curseur ni à l'espace final.
				if (f.type !== "check" && shown === this.plain(v).trim()) continue;
			}
			if (ai) {
				el.textContent = this.plain(v);
				el.style.display = v ? "" : "none";
				continue;
			}
			if (f.type === "check") el.checked = !!v;
			else {
				el.value = this.plain(v);
				this.grow(el);
			}
		}
	},

	// Valeurs du formulaire. Un champ non modifié garde sa valeur d'origine,
	// mise en forme intérieure comprise (« plain » en a ôté les balises).
	read(form) {
		let values = {};
		for (let name of Object.keys(form._fields)) {
			let { f, el, ai } = form._fields[name];
			let raw = (form._raw && form._raw[name]) || "";
			if (ai) { values[name] = raw; continue; }
			let v = f.type === "check" ? (el.checked ? "true" : "") : String(el.value || "").trim();
			values[name] = (f.type !== "check" && v === this.plain(raw).trim()) ? raw : v;
		}
		return values;
	},

	schedule(card, form, delay) {
		let w = card.ownerDocument.defaultView;
		if (form._timer) w.clearTimeout(form._timer);
		form._timer = w.setTimeout(() => {
			form._timer = null;
			this.save(card, form).catch(e => {
				log("champs de carte : " + e);
				form._status.textContent = Annota.t("card.error");
			});
		}, delay);
	},

	// Enregistre sans attendre ce qui a été tapé.
	flush(card, form) {
		if (!form._dirty) return;
		if (form._timer) card.ownerDocument.defaultView.clearTimeout(form._timer);
		form._timer = null;
		this.save(card, form).catch(e => log("champs de carte : " + e));
	},

	// Annotation du formulaire (celle pour laquelle il a été construit), ou
	// celle de la carte quand elle n'en a pas.
	async item(card, form) {
		let { reader, annotation } = card._annotaCtx;
		let id = (form && form._annotaID) || annotation.id;
		let att = await Zotero.Items.getAsync(reader.itemID);
		if (!att) return null;
		return Zotero.Items.getByLibraryAndKeyAsync(att.libraryID, id);
	},

	// Commentaire recomposé selon la mise en page de la couleur.
	compose(item, form, values) {
		let entry = Annota.getColorEntry(Annota.keyForItem(item));
		let ctx = Annota.getContext(item);
		ctx.references = form._annotaRefs || "";
		let vars = Annota.buildVars({ text: (item.annotationText || "").trim(), ctx,
			comment: "", fields: values });
		vars.ai = "";
		return Annota.renderTemplate(Annota.effectiveTemplate(entry), vars);
	},

	async save(card, form) {
		let item = await this.item(card, form);
		if (!item) return;
		let values = this.read(form);
		let comment = this.compose(item, form, values);
		form._dirty = false;
		if (comment === String(item.annotationComment || "")) return;
		this.remember(item, values, form._annotaRefs, comment);
		item.annotationComment = comment;
		Annota.setFailedTag(item, false);
		await item.saveTx();
		form._raw = Object.assign({}, values);
		form._status.textContent = Annota.t("card.saved");
		card.ownerDocument.defaultView.setTimeout(() => { form._status.textContent = ""; }, 1500);
	},

	// Le modèle remplit les champs restés vides, comme à la création ; ce qui
	// est tapé n'est jamais réécrit. Avec « only », seuls ces champs sont
	// redemandés, et leur valeur actuelle est remplacée.
	async fillWithAI(card, button, only) {
		let notReady = Annota.providerReadyError();
		if (notReady) {
			toast("Annota", notReady, "error");
			return;
		}
		// Carte repliée : pas de formulaire, on part des valeurs connues.
		let form = card.querySelector(":scope > .annota-card-form");
		let setStatus = (msg) => { if (form && form._status) form._status.textContent = msg; };
		if (form && form._timer) {
			card.ownerDocument.defaultView.clearTimeout(form._timer);
			form._timer = null;
		}
		let item = await this.item(card, form);
		if (!item) return;
		let cfg = this.entryFor(Annota.keyForItem(item));
		if (!cfg) return;
		let known = form ? null
			: this.resolve(cfg.entry, cfg.schema, item.libraryID, card._annotaCtx.annotation);
		if (!form && !known) return;
		button.disabled = true;
		button.classList.add("annota-busy");
		setStatus(Annota.t("card.filling"));
		try {
			// Zone encadrée : le texte qu'elle contient tient lieu de passage.
			let text = item.annotationType === "image"
				? await Annota.areaText(item) : (item.annotationText || "").trim();
			let values = form ? this.read(form) : known.values;
			let built = {};
			let comment = await Annota.buildComment({
				text, ctx: Annota.getContext(item), color: Annota.keyForItem(item),
				comment: "", fields: values, only,
				getRefs: () => Annota.getReferences(item, text), out: built
			});
			if (comment === null) return;
			let filled = built.values || values;
			let refs = built.refs || (form && form._annotaRefs) || (known && known.references) || "";
			// Champs retouchés pendant que le modèle travaillait : gardés.
			if (form) {
				let now = this.read(form);
				let changed = Object.keys(now).filter(n => now[n] !== values[n]
					&& !(Array.isArray(only) && only.includes(n)));
				if (changed.length) {
					filled = Object.assign({}, filled);
					for (let n of changed) filled[n] = now[n];
					form._annotaRefs = refs;
					comment = this.compose(item, form, filled);
				}
			}
			this.remember(item, filled, refs, comment);
			item.annotationComment = comment;
			Annota.setFailedTag(item, false);
			await item.saveTx();
			if (form) {
				form._annotaRefs = refs;
				form._dirty = false;
				this.fill(form, { values: filled });
			}
			setStatus(Annota.t("card.saved"));
		}
		catch (e) {
			setStatus(Annota.t("card.error"));
			toast("Annota", Annota.t("gen.failed", { msg: e.message || e }), "error");
		}
		finally {
			button.disabled = false;
			button.classList.remove("annota-busy");
		}
	}
};
