/* Wikipedia draw importer — parsing only (no DOM), so it can be tested in Node.
 *
 * Reads the wikitext of an "<Event> – Singles" article and returns the players
 * in the main draw and in the qualifying draw, with their entry status
 * (direct entry, wild card, protected ranking). It never touches seeding:
 * seeds and entry ranks always come from the save's own rankings.
 */
(function(root){
  "use strict";

  const SPECIAL = {"ł":"l","Ł":"l","đ":"d","Đ":"d","ø":"o","Ø":"o","ß":"ss","æ":"ae","Æ":"ae","œ":"oe","ð":"d","þ":"th","ı":"i"};

  function normName(s){
    return String(s || "")
      .replace(/[łŁđĐøØßæÆœðþı]/g, c => SPECIAL[c] || c)
      .normalize("NFD").replace(/[̀-ͯ]/g, "")
      .toLowerCase().replace(/[^a-z0-9]/g, "");
  }

  function titleFromUrl(url){
    let u;
    try{ u = new URL(String(url).trim()); }catch(e){ return null; }
    if(!/(^|\.)wikipedia\.org$/i.test(u.hostname)) return null;
    let title = null;
    if(u.pathname.indexOf("/wiki/") === 0) title = decodeURIComponent(u.pathname.slice(6));
    else if(u.searchParams.get("title")) title = u.searchParams.get("title");
    if(!title) return null;
    return {host: u.hostname, title: title.replace(/_/g, " ")};
  }

  function apiUrl(host, title){
    return "https://" + host + "/w/api.php?action=parse&prop=wikitext&format=json&formatversion=2&redirects=1&origin=*&page=" + encodeURIComponent(title);
  }

  // Splits on top-level "|" (ignores pipes inside {{ }} and [[ ]]).
  function splitTopLevel(body){
    const parts = [];
    let cur = "", brace = 0, brack = 0;
    for(let i = 0; i < body.length; i++){
      const two = body.substr(i, 2);
      if(two === "{{"){ brace++; cur += two; i++; continue; }
      if(two === "}}"){ brace--; cur += two; i++; continue; }
      if(two === "[["){ brack++; cur += two; i++; continue; }
      if(two === "]]"){ brack--; cur += two; i++; continue; }
      const ch = body[i];
      if(ch === "|" && brace === 0 && brack === 0){ parts.push(cur); cur = ""; continue; }
      cur += ch;
    }
    parts.push(cur);
    return parts;
  }

  // Finds the matching "}}" for a "{{" at index start. Returns end index (exclusive) or -1.
  function findTemplateEnd(text, start){
    let depth = 0;
    for(let i = start; i < text.length - 1; i++){
      const two = text.substr(i, 2);
      if(two === "{{"){ depth++; i++; }
      else if(two === "}}"){ depth--; i++; if(depth === 0) return i + 1; }
    }
    return -1;
  }

  // Heading outline: [{pos, level, title}]
  function headings(text){
    const out = [];
    const re = /^(={2,6})\s*(.+?)\s*\1\s*$/gm;
    let m;
    while((m = re.exec(text))){
      out.push({pos: m.index, level: m[1].length, title: m[2].replace(/<[^>]+>|\[\[|\]\]|'''?/g, "").trim()});
    }
    return out;
  }
  function ancestorsAt(hs, pos){
    const chain = [];
    for(const h of hs){
      if(h.pos > pos) break;
      while(chain.length && chain[chain.length - 1].level >= h.level) chain.pop();
      chain.push(h);
    }
    return chain;
  }

  // Every bracket template in the text: {name, params:{key:value}, pos}
  function findBrackets(text){
    const out = [];
    const re = /\{\{\s*([^|{}\n]*)/g;
    let m;
    while((m = re.exec(text))){
      const name = m[1].trim();
      const looksBracket = /bracket/i.test(name) || /^\d+\s*team/i.test(name);
      if(!looksBracket) continue;
      const end = findTemplateEnd(text, m.index);
      if(end < 0) continue;
      const inner = text.slice(m.index + 2, end - 2);
      const parts = splitTopLevel(inner);
      parts.shift();
      const params = {};
      parts.forEach(p => {
        const eq = p.indexOf("=");
        if(eq < 0) return;
        params[p.slice(0, eq).trim()] = p.slice(eq + 1).trim();
      });
      out.push({name, params, pos: m.index});
      re.lastIndex = end;
    }
    return out;
  }

  function stripMarkup(s){
    return String(s || "")
      .replace(/<ref[^>]*\/>/gi, "").replace(/<ref[^>]*>[\s\S]*?<\/ref>/gi, "")
      .replace(/<!--[\s\S]*?-->/g, "").replace(/<[^>]+>/g, "");
  }

  // "{{flagicon|GER}} [[Angelique Kerber]]" -> {name, country}
  function parseTeam(raw){
    let s = stripMarkup(raw).trim();
    if(!s) return null;
    let country = "";
    const flagRe = /\{\{\s*(flagicon|flag|flagathlete|flagcountry|flagdeco|flagg)\s*\|([^{}]*)\}\}/i;
    const fm = s.match(flagRe);
    if(fm){
      const args = splitTopLevel(fm[2]).map(a => a.trim());
      if(/^flagathlete$/i.test(fm[1])){
        const code = args.slice(1).find(a => /^[A-Za-z]{3}$/.test(a));
        if(code) country = code.toUpperCase();
        const link = args[0].match(/\[\[([^\]]+)\]\]/);
        if(link && !/\[\[/.test(s.replace(fm[0], ""))) s = s.replace(fm[0], "[[" + link[1] + "]]");
      } else {
        const code = args.find(a => /^[A-Za-z]{2,3}$/.test(a));
        if(code) country = code.toUpperCase();
      }
    }
    s = s.replace(/\{\{[^{}]*\}\}/g, " ");
    let name = "";
    const lm = s.match(/\[\[([^\]]+)\]\]/);
    if(lm){
      const parts = lm[1].split("|");
      name = (parts[1] || parts[0]).trim();
    } else {
      name = s.replace(/'''?/g, "").trim();
    }
    name = name.replace(/\s*\((tennis|tennis player|born \d{4})\)\s*$/i, "").replace(/'''?/g, "").replace(/\s+/g, " ").trim();
    if(!name) return null;
    if(/^(bye|qualifier|lucky loser|w\/o|walkover|tbd|tba)$/i.test(name)) return null;
    return {name, country};
  }

  function parseSeedCell(raw){
    const s = stripMarkup(raw).replace(/\{\{[^{}]*\}\}/g, "").replace(/'''?/g, "").trim();
    if(!s) return {seed: null, tag: ""};
    if(/^\d+$/.test(s)) return {seed: Number(s), tag: ""};
    return {seed: null, tag: s.toUpperCase().replace(/[^A-Z]/g, "")};
  }

  // Players from one bracket. rounds: which RD numbers to read (bye-seeds can sit in RD2).
  function playersOfBracket(br, rounds){
    const seen = new Map();
    const re = /^RD(\d+)-(team|seed)(\d+)$/i;
    const cells = {};
    Object.keys(br.params).forEach(k => {
      const m = k.match(re);
      if(!m) return;
      const rd = Number(m[1]);
      if(rounds.indexOf(rd) < 0) return;
      const key = rd + ":" + Number(m[3]);
      cells[key] = cells[key] || {rd, idx: Number(m[3])};
      cells[key][m[2].toLowerCase()] = br.params[k];
    });
    Object.keys(cells).sort((a, b) => {
      const A = cells[a], B = cells[b];
      return A.rd - B.rd || A.idx - B.idx;
    }).forEach(k => {
      const c = cells[k];
      if(!c.team) return;
      const team = parseTeam(c.team);
      if(!team) return;
      const seedInfo = parseSeedCell(c.seed);
      const nk = normName(team.name);
      if(!nk) return;
      const prev = seen.get(nk);
      if(prev){
        if(!prev.country && team.country) prev.country = team.country;
        if(!prev.tag && !prev.seed) { prev.tag = seedInfo.tag; prev.seed = seedInfo.seed; }
        return;
      }
      seen.set(nk, {name: team.name, country: team.country, seed: seedInfo.seed, tag: seedInfo.tag});
    });
    return Array.from(seen.values());
  }

  /* Returns {main:[...], qual:[...], skipped:[...], warnings:[...]}.
   * Each player: {name, country, section:"main"|"qual", kind:"none"|"wc"|"pr", tag}
   * Players who came through qualifying (Q) or as lucky losers (LL) are not
   * main-draw entries on their own — they're picked up from the qualifying draw.
   */
  function parseDraw(wikitext){
    const text = String(wikitext || "");
    const hs = headings(text);
    const brackets = findBrackets(text);
    const warnings = [];
    if(!brackets.length){
      return {main: [], qual: [], skipped: [], warnings: ["No draw brackets were found on that page."]};
    }
    const mainBr = [], qualBr = [];
    brackets.forEach(br => {
      const chain = ancestorsAt(hs, br.pos);
      const inQual = chain.some(h => /qualif/i.test(h.title));
      (inQual ? qualBr : mainBr).push(br);
    });

    const kindOf = tag => tag === "WC" ? "wc" : (tag === "PR" ? "pr" : "none");
    const skipped = [];
    const byName = new Map();

    mainBr.forEach(br => {
      playersOfBracket(br, [1, 2]).forEach(p => {
        const nk = normName(p.name);
        if(p.tag === "Q" || p.tag === "LL"){
          // Came through qualifying; will be found there as a qualifying entrant.
          if(!byName.has(nk) && !skipped.some(s => normName(s.name) === nk)) skipped.push({name: p.name, country: p.country, tag: p.tag});
          return;
        }
        if(byName.has(nk)){
          const prev = byName.get(nk);
          if(prev.kind === "none" && kindOf(p.tag) !== "none") prev.kind = kindOf(p.tag);
          return;
        }
        byName.set(nk, {name: p.name, country: p.country, section: "main", kind: kindOf(p.tag), tag: p.tag, seed: p.seed});
      });
    });
    const main = Array.from(byName.values());

    const qualMap = new Map();
    qualBr.forEach(br => {
      playersOfBracket(br, [1, 2]).forEach(p => {
        const nk = normName(p.name);
        if(byName.has(nk)) return; // already a direct main-draw player (e.g. a duplicate listing)
        if(qualMap.has(nk)){
          const prev = qualMap.get(nk);
          if(prev.kind === "none" && kindOf(p.tag) !== "none") prev.kind = kindOf(p.tag);
          return;
        }
        qualMap.set(nk, {name: p.name, country: p.country, section: "qual", kind: kindOf(p.tag), tag: p.tag, seed: p.seed});
      });
    });
    const qual = Array.from(qualMap.values());

    // Qualifiers and lucky losers that never show up in a qualifying bracket on this page.
    const qualNames = new Set(qual.map(p => normName(p.name)));
    const orphan = skipped.filter(s => !qualNames.has(normName(s.name)));
    if(orphan.length){
      warnings.push(orphan.length + " qualifier/lucky-loser name" + (orphan.length === 1 ? "" : "s") +
        " in the main draw weren't found in this page's qualifying draw (" + orphan.map(o => o.name).slice(0, 4).join(", ") + (orphan.length > 4 ? ", …" : "") + ").");
    }
    if(!main.length) warnings.push("No main-draw players were found.");
    if(!qual.length) warnings.push("No qualifying draw was found on this page.");
    return {main, qual, skipped, warnings};
  }

  // Match a Wikipedia name to a player already in the save.
  // players: [{id, name}] -> {player, fuzzy} or null
  function matchPlayer(name, players){
    const nk = normName(name);
    const exact = players.filter(p => normName(p.name) === nk);
    if(exact.length === 1) return {player: exact[0], fuzzy: false};
    if(exact.length > 1) return {player: exact[0], fuzzy: true};
    const parts = String(name).trim().split(/\s+/);
    if(parts.length < 2) return null;
    const last = normName(parts[parts.length - 1]);
    const first = normName(parts[0]);
    const cand = players.filter(p => {
      const pp = String(p.name).trim().split(/\s+/);
      if(pp.length < 2) return false;
      return normName(pp[pp.length - 1]) === last && normName(pp[0]).slice(0, 3) === first.slice(0, 3);
    });
    if(cand.length === 1) return {player: cand[0], fuzzy: true};
    return null;
  }

  const api = {normName, titleFromUrl, apiUrl, parseDraw, matchPlayer, parseTeam, findBrackets, splitTopLevel};
  if(typeof module !== "undefined" && module.exports) module.exports = api;
  root.WikiDraw = api;
})(typeof window !== "undefined" ? window : globalThis);
