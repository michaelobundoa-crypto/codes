// Fills genre, description and length, plus each episode's name, description and minutes
(() => {
  const json = async u => { const r = await fetch(u); if (!r.ok) throw new Error("The details source did not answer."); return r.json(); };
  const plain = t => t.toLowerCase().replace(/&/g, "and").replace(/[^\p{L}\p{N}]/gu, "");
  const text = html => new DOMParser().parseFromString(html || "", "text/html").body.textContent.trim();
  const na = v => v && v !== "N/A" ? v : null;
  const clean = name => name.replace(/[._]+/g, " ")
    .replace(/\b(s\d{1,2}\s?e\d{1,3}|2160p|1080p|720p|480p|dual audio|web[- ]?dl|webrip|bluray|hdrip)\b.*$/i, "")
    .replace(/\s*[\(\[]?(19|20)\d\d[\)\]]?\s*$/, "").replace(/[\(\[]\s*$/, "").trim();
  const onlyEmpty = (row, found) => Object.fromEntries(Object.entries(found).filter(([k, v]) => v && !row[k]));

  function minutesOf(file) {
    return new Promise(done => {
      const v = document.createElement("video"), src = URL.createObjectURL(file);
      const end = m => { clearTimeout(timer); URL.revokeObjectURL(src); done(m); };
      const timer = setTimeout(() => end(null), 10000);
      v.preload = "metadata";
      v.onloadedmetadata = () => end(Number.isFinite(v.duration) ? Math.max(1, Math.round(v.duration / 60)) : null);
      v.onerror = () => end(null);
      v.src = src;
    });
  }

  async function details(id) {
    const s = must(await db.from("series").select("*, episodes(id,season,number,name,about,minutes)").eq("id", id).single());
    const name = clean(s.title) || s.title;
    if (!s.is_movie) {
      const show = await json("https://api.tvmaze.com/singlesearch/shows?q=" + encodeURIComponent(name)).catch(() => null);
      if (!show || plain(show.name) !== plain(name)) return say(`No exact series match for "${name}". Check the title.`);
      const change = onlyEmpty(s, {
        about: text(show.summary), genre: show.genres.join(",").replace("Science-Fiction", "Sci-Fi"),
        year: Number((show.premiered || "").slice(0, 4)), language: show.language,
        rating: show.rating?.average ? show.rating.average + "/10" : null
      });
      if (Object.keys(change).length) must(await db.from("series").update(change).eq("id", id));
      const list = await json(`https://api.tvmaze.com/shows/${show.id}/episodes`);
      for (const e of s.episodes) {
        const hit = list.find(x => x.season === e.season && x.number === e.number);
        if (!hit) continue;
        const fill = onlyEmpty(e, { name: hit.name, about: text(hit.summary), minutes: hit.runtime });
        if (Object.keys(fill).length) must(await db.from("episodes").update(fill).eq("id", e.id));
      }
    } else if (!s.is_collection) {
      const key = (localStorage.getItem("omdbKey") || "").trim();
      if (!key) return;
      const d = await json(`https://www.omdbapi.com/?apikey=${encodeURIComponent(key)}&type=movie&plot=full&t=${encodeURIComponent(name)}` + (s.year ? "&y=" + s.year : ""));
      if (d.Response === "False") return say(`No film match for "${name}". Check the title.`);
      const change = onlyEmpty(s, {
        about: na(d.Plot), genre: na(d.Genre)?.replaceAll(", ", ","), cast_list: na(d.Actors), director: na(d.Director),
        year: parseInt(d.Year, 10) || null, language: na(d.Language)?.split(",")[0],
        rating: na(d.imdbRating) ? d.imdbRating + "/10" : null, minutes: parseInt(d.Runtime, 10) || null
      });
      if (plain(d.Title) === plain(name)) change.title = d.Title;
      if (Object.keys(change).length) must(await db.from("series").update(change).eq("id", id));
    }
    say("Details filled. Please check them.");
  }

  const before = upload;
  upload = async (bucket, path, file, save) => {
    await before(bucket, path, file, save);
    const id = bucket === "videos" && path.split("/")[1];
    if (!id || id === "pre" || id === "previews") return;
    try {
      // Only main videos have an episode row with this path (quality and language versions do not)
      const row = (await db.from("episodes").select("id, minutes, series!inner(is_movie, is_collection, minutes)").eq("video_path", path).maybeSingle()).data;
      if (!row) return;
      const minutes = await minutesOf(file);
      if (minutes) {
        must(await db.from("episodes").update({ minutes }).eq("id", row.id));
        if (row.series.is_movie && !row.series.is_collection) must(await db.from("series").update({ minutes }).eq("id", id));
      }
      await details(id);
    } catch (err) { say("Video saved. Details not filled: " + err.message); }
  };

  const cardNow = card;
  card = s => {
    const c = cardNow(s);
    c.querySelector("h2").after(btn("Fill episode details", async () => {
      try { await details(s.id); } catch (err) { say(err.message); }
      manage();
    }));
    return c;
  };
})();

// Make pictures for titles that have a video but no poster
(() => {
  // Returns a still from the video, skipping frames that are nearly black
  function still(src) {
    return new Promise(done => {
      const v = document.createElement("video"), points = [0.15, 0.3, 0.5];
      let i = 0;
      const end = blob => { clearTimeout(timer); v.removeAttribute("src"); v.load(); done(blob); };
      const timer = setTimeout(() => end(null), 45000);
      const seek = () => v.currentTime = Math.max(1, v.duration * points[i]);
      v.crossOrigin = "anonymous"; v.muted = true; v.preload = "auto";
      v.onerror = () => end(null);
      v.onloadedmetadata = seek;
      v.onseeked = () => {
        if (!v.videoWidth) return end(null);
        const c = document.createElement("canvas"), x = c.getContext("2d");
        c.width = Math.min(1280, v.videoWidth);
        c.height = Math.round(c.width * v.videoHeight / v.videoWidth);
        x.drawImage(v, 0, 0, c.width, c.height);
        try {
          const d = x.getImageData(0, 0, c.width, c.height).data;
          let light = 0, n = 0;
          for (let p = 0; p < d.length; p += 400, n++) light += d[p] + d[p + 1] + d[p + 2];
          if (light / n < 60 && ++i < points.length) return seek();
          c.toBlob(end, "image/jpeg", 0.85);
        } catch { end(null); }
      };
      v.src = src;
    });
  }

  let working = false;
  async function fillPictures() {
    if (working || busy) return;
    const missing = all.filter(s => !s.poster_path && s.episodes.some(e => e.video_path));
    if (!missing.length) return;
    working = true;
    let made = 0;
    const failed = [];
    for (const [n, s] of missing.entries()) {
      say(`Making picture ${n + 1} of ${missing.length}: ${s.title}`);
      try {
        const first = [...s.episodes].filter(e => e.video_path).sort((a, b) => a.season - b.season || a.number - b.number)[0];
        const link = await db.storage.from("videos").createSignedUrl(first.video_path, 600);
        if (link.error) throw link.error;
        const picture = await still(link.data.signedUrl);
        if (!picture) throw new Error("no frame");
        const name = s.id + "/auto-" + Date.now() + ".jpg";
        const up = await db.storage.from("posters").upload(name, picture, { contentType: "image/jpeg" });
        if (up.error) throw up.error;
        must(await db.from("series").update({ poster_path: name }).eq("id", s.id));
        made++;
      } catch { failed.push(s.title); }
    }
    await manage();
    working = false;
    say(`${made} picture(s) made.` + (failed.length ? " Could not make: " + failed.join(", ") : ""));
  }

  $("filters").before(btn("Make missing pictures", fillPictures, false, "go"));

  // Also run once by itself each time the dashboard is opened
  let started = false;
  const refresh = manage;
  manage = async (...args) => {
    await refresh(...args);
    if (!started) { started = true; setTimeout(fillPictures, 1500); }
  };
})();

// Paste pictures and videos (Ctrl+V, or the button for a copied picture)
(() => {
  async function savePicture(s, file, field) {
    if (field === "title_logo" && !/png|webp/.test(file.type)) return say("A logo must be a PNG or WEBP picture.");
    const name = s.id + (field === "title_logo" ? "/logo-" : "/paste-") + crypto.randomUUID();
    try {
      const up = await db.storage.from("posters").upload(name, file, { contentType: file.type });
      if (up.error) throw up.error;
      must(await db.from("series").update({ [field]: name }).eq("id", s.id));
      if (s[field]) await db.storage.from("posters").remove([s[field]]);
      await manage();
      say("Picture saved.");
    } catch (err) { say("Picture not saved: " + err.message); }
  }

  let current = null; // the open title and its paste box

  function handle(files) {
    const list = [...files];
    const videos = list.filter(f => f.type.startsWith("video/") || /\.(mp4|m4v|mov|mkv|webm)$/i.test(f.name));
    const open = current && current.box.isConnected && current.box.offsetParent ? current : null;
    if (videos.length) return bulk(videos, open ? open.s : null, open ? latestSeason(open.s) : 1);
    const image = list.find(f => /^image\/(jpeg|png|webp)$/.test(f.type));
    if (!image) return say("Nothing to paste. Copy a picture (JPG, PNG, WEBP) or a video file.");
    if (!open) return say("Open a title first, then paste its picture.");
    const choice = el("div", "", "ep"), preview = el("img");
    preview.src = URL.createObjectURL(image); preview.width = 90; preview.alt = "Pasted picture";
    choice.append(preview,
      btn("Use as poster and wallpaper", () => savePicture(open.s, image, "poster_path"), false, "go"),
      btn("Use as logo", () => savePicture(open.s, image, "title_logo")));
    open.box.replaceChildren(open.hint, choice);
  }

  addEventListener("paste", e => {
    if (!e.clipboardData.files.length) return; // ordinary text pasting stays as normal
    e.preventDefault();
    handle(e.clipboardData.files);
  });

  const cardNow = card;
  card = s => {
    const c = cardNow(s), box = el("div", "", "box");
    const hint = el("div", "Paste here with Ctrl+V: a picture or a video file.");
    box.style.borderStyle = "dashed";
    box.append(hint, btn("Paste copied picture", async () => {
      try {
        for (const item of await navigator.clipboard.read()) {
          const type = item.types.find(t => t.startsWith("image/"));
          if (type) return handle([new File([await item.getType(type)], "pasted", { type })]);
        }
        say("There is no picture on the clipboard.");
      } catch { say("The browser did not allow pasting. Use Ctrl+V."); }
    }));
    current = { s, box, hint: box.firstChild };
    c.querySelector("h2").after(box);
    return c;
  };
})();

// Paste a whole block of details; it is sorted into the fields the website shows
function parseDetails(text) {
  const labels = [["about", "description"], ["title", "title"], ["year", "year"], ["age", "age rating"],
    ["advisory", "content warnings?"], ["cast_list", "cast"], ["language", "language"], ["banner", "banner message"],
    ["director", "director"], ["minutes", "running time|duration"], ["genre", "genres"], ["mood", "this title is"],
    ["skip", "other genres|rating|rotten tomatoes"]];
  const out = {}, lines = text.replace(/\r/g, "").split("\n");
  let field = null;
  for (const raw of lines) {
    const line = raw.replace(/^[\s*•\-#]+/, "").replace(/\*\*/g, "").trim();
    const imdb = line.match(/^IMDb\s*:?[^\d]*(\d+(\.\d)?)\s*\/\s*10/i);
    if (imdb) { out.rating = imdb[1] + "/10"; field = null; continue; }
    const hit = labels.find(([, l]) => new RegExp(`^(${l})\\s*(:|$)`, "i").test(line));
    if (hit) {
      field = hit[0] === "skip" ? null : hit[0];
      const value = line.slice(line.indexOf(":") + 1 || line.length).trim();
      if (field && value) out[field] = value;
      if (field && value && field !== "about") field = null;
    } else if (field && line) {
      out[field] = out[field] ? out[field] + (field === "about" ? " " : ", ") + line : line;
      if (field !== "about") field = null;
    }
  }
  if (out.genre) out.genre = out.genre.split(/[☑✅✔✓,|•]+/).map(g => g.replace(/\uFE0F/g, "").trim()).filter(Boolean).join(",");
  if (out.year) out.year = parseInt(out.year.match(/(19|20)\d\d/)?.[0], 10) || undefined;
  if (out.minutes) {
    const h = out.minutes.match(/(\d+)\s*h/i), m = out.minutes.match(/(\d+)\s*m/i);
    out.minutes = (h ? h[1] * 60 : 0) + (m ? +m[1] : 0) || parseInt(out.minutes, 10) || undefined;
  }
  if (out.age) out.age = out.age.match(/(\d+)\s*\+?/)?.[1] || (/^(R|NC-17|TV-MA)\b/i.test(out.age) ? "18" : out.age.split(" ")[0]);
  if (out.cast_list) out.cast_list = out.cast_list.replace(/\.$/, "");
  return Object.fromEntries(Object.entries(out).filter(([, v]) => v));
}

(() => {
  if (typeof document === "undefined") return;
  const names = { title: "Title", rating: "IMDb rating", genre: "Genres", year: "Year", age: "Age rating", advisory: "Content warnings",
    cast_list: "Cast", language: "Language", banner: "Banner message", director: "Director", minutes: "Minutes", mood: "This title is", about: "Description" };

  // target is an existing title, or null to create a new one
  function pasteBox(target) {
    const box = el("details", "", "more"), area = el("textarea"), preview = el("div"), kind = el("select");
    area.rows = 10; area.placeholder = "Paste all the details here"; area.setAttribute("aria-label", area.placeholder);
    kind.append(new Option("Movie", "movie"), new Option("Series", "series"));
    let found = {};
    const save = btn("Save these details", async () => {
      if (!Object.keys(found).length) return say("Paste the details first.");
      if (!target && !found.title) return say("The text needs a line starting with Title:");
      if (!target && all.some(s => s.title.toLowerCase() === found.title.toLowerCase()))
        return say("That title exists. Open it and paste the details there.");
      const r = target
        ? await db.from("series").update(found).eq("id", target.id)
        : await db.from("series").insert({ ...found, is_movie: kind.value === "movie", price_ksh: 199, hidden: true });
      if (r.error) return say("Not saved: " + r.error.message);
      await manage();
      say(target ? "Details saved." : "Title added. Now upload its video.");
    }, false, "go");
    area.oninput = () => {
      found = parseDetails(area.value);
      preview.replaceChildren(...Object.keys(names).filter(k => found[k]).map(k => el("p", `${names[k]}: ${found[k]}`)));
    };
    box.append(el("summary", "Paste all details at once"), area);
    if (!target) box.append(kind);
    box.append(preview, save);
    return box;
  }

  document.querySelector('[data-p="new"]').prepend(pasteBox(null));
  const cardNow = card;
  card = s => {
    const c = cardNow(s);
    c.querySelector("h2").after(pasteBox(s));
    return c;
  };
})();
