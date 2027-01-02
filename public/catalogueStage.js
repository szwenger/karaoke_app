// The right-hand side of the artist catalogue on a wide screen: covers drifting
// by while no artist is open, and the opened artist's covers in front of their
// photo. Decoration for the list next to it, so it is hidden from screen
// readers and can't be reached with Tab; only the photo credit can.
// On a narrow screen nothing here runs and nothing is loaded.
window.createCatalogueStage = function createCatalogueStage(stage, { loadImages, onPickArtist, onPickSong }) {
  const MAX_COVERS = 24;
  const MAX_TILT = 5; // degrees
  const SWAP_MS = 2600;
  const wide = window.matchMedia('(min-width: 900px)');
  let draw = null; // draws what is showing now, again after a resize
  let layer = null;
  let current = null; // the open artist's { highlight, setPhotos }
  let swapTimer;

  const random = (min, max) => min + Math.random() * (max - min);
  // The same address as in the song list, so the browser already has it.
  const thumbUrl = (id) => `/api/songs/${encodeURIComponent(id)}/thumbnail`;
  function el(tag, className, text) {
    const node = document.createElement(tag);
    node.className = className;
    if (text != null) node.textContent = text;
    return node;
  }
  function coverImage(id, onError) {
    const img = el('img', 'stage-cover');
    img.alt = '';
    img.dataset.src = thumbUrl(id); // loaded a few at a time by loadImages, after the list's own
    img.style.visibility = 'hidden'; // no empty box while it waits
    img.addEventListener('load', () => img.style.removeProperty('visibility'), { once: true });
    img.addEventListener('error', onError, { once: true });
    return img;
  }
  function button(className) {
    const node = el('button', className);
    node.type = 'button';
    node.tabIndex = -1;
    return node;
  }

  function show(next) {
    clearInterval(swapTimer);
    const old = layer;
    layer = next;
    if (next) stage.append(next);
    if (old) {
      old.classList.add('leaving');
      setTimeout(() => old.remove(), 450);
    }
    loadImages();
  }

  function drawDrift(covers) {
    current = null;
    const next = el('div', 'stage-layer stage-drift');
    next.setAttribute('aria-hidden', 'true');
    const width = stage.clientWidth;
    covers.forEach(({ key, songId }, i) => {
      const depth = ((i * 7) % covers.length) / covers.length; // 0 far away, 1 close
      const size = 90 + depth * depth * 150;
      const seconds = 150 - depth * 80;
      const floater = button('stage-floater');
      floater.style.cssText = `width:${size}px;left:${((i + Math.random()) / covers.length) * (width - size)}px;opacity:${0.55 + depth * 0.45};z-index:${Math.round(depth * 2)};`
        + `--time:${seconds}s;--delay:${-Math.random() * seconds}s;--from:${random(-14, 14)}deg;--to:${random(-14, 14)}deg`;
      floater.append(coverImage(songId, () => floater.remove()));
      floater.addEventListener('click', () => onPickArtist(key));
      next.append(floater);
    });
    show(next);
  }

  // Songs of one album share a cover, so it is shown once. A song without a
  // real cover only has a frame of its video, usually lyrics on black: left out,
  // and if that is true for all of them, cards with the titles are shown.
  function drawArtist({ name, countText, songs, showCovers }, photos) {
    const next = el('div', 'stage-layer stage-artist');
    const art = el('div', 'stage-art');
    art.setAttribute('aria-hidden', 'true');
    const albumOf = (song) => song.album?.trim().toLowerCase() || song.id;
    const withCover = showCovers ? songs.filter((s) => s.hasThumbnail && s.thumbnailStreamIndex != null) : [];
    const cards = withCover.length === 0;
    const keyOf = cards ? (song) => song.id : albumOf;
    const shown = [...new Map([...(cards ? songs : withCover)].reverse().map((s) => [keyOf(s), s])).values()].reverse();
    const songById = new Map(songs.map((s) => [s.id, s]));

    const backdrop = el('div', 'stage-photo soft');
    if (!cards) backdrop.append(coverImage(withCover[0].id, () => backdrop.replaceChildren()));
    const title = el('div', 'stage-name', name);
    const line = el('div', 'stage-line', countText);
    title.append(line);
    const credit = el('div', 'stage-credit');
    art.append(backdrop, el('div', 'stage-scrim'));

    // The largest covers that fit above the name.
    const count = Math.min(shown.length, MAX_COVERS);
    const width = stage.clientWidth - 170;
    const height = stage.clientHeight - 340;
    let cell = 0;
    let columns = 1;
    for (let c = 1; c <= count; c++) {
      const fits = Math.min(width / c, height / Math.ceil(count / c));
      if (fits > cell) [cell, columns] = [fits, c];
    }
    cell = Math.max(60, Math.min(cell, 460));
    const size = cell * 0.82;
    const rows = Math.ceil(count / columns);

    const slots = [];
    function fill(slot, song) {
      slot.dataset.id = song.id;
      slot.dataset.key = keyOf(song);
      const card = () => {
        const node = el('div', 'stage-cover stage-card');
        const longestWord = Math.max(...song.title.split(/\s+/).map((w) => w.length));
        node.style.fontSize = `${size * Math.min(0.1, 1 / longestWord)}px`;
        node.append(el('span', '', song.title));
        return node;
      };
      const holder = slot.firstChild;
      holder.replaceChildren(cards ? card() : coverImage(song.id, () => holder.replaceChildren(card())));
    }
    for (let i = 0; i < count; i++) {
      const row = Math.floor(i / columns);
      const inRow = row === rows - 1 ? count - columns * (rows - 1) : columns;
      const jitter = () => (cell - size) / 2 + random(-0.05, 0.05) * cell;
      const x = 76 + (width - inRow * cell) / 2 + (i % columns) * cell + jitter();
      const y = 50 + (height - rows * cell) / 2 + row * cell + jitter();
      const tilt = random(-MAX_TILT, MAX_TILT);
      const slot = button('stage-slot entering');
      slot.style.cssText = `width:${size}px;--wait:${Math.min(i * 32, 620)}ms;transform:translate(${x + random(-260, 260)}px,${y + random(160, 420)}px) rotate(${tilt * 4}deg) scale(.92)`;
      const holder = el('div', 'stage-bob');
      holder.style.cssText = `--time:${random(3.5, 6.5)}s;--delay:${-random(0, 6)}s`;
      slot.append(holder);
      fill(slot, shown[i]);
      slot.addEventListener('mouseenter', () => highlight(slot.dataset.id));
      slot.addEventListener('mouseleave', () => highlight(null));
      slot.addEventListener('click', () => onPickSong(slot.dataset.id));
      slots.push(slot);
      art.append(slot);
      requestAnimationFrame(() => requestAnimationFrame(() => {
        slot.classList.remove('entering');
        slot.style.transform = `translate(${x}px,${y}px) rotate(${tilt}deg)`;
      }));
      setTimeout(() => slot.style.removeProperty('--wait'), 1400);
    }

    let turn = 0;
    const nextSlot = () => slots[(turn += 7) % count];
    function highlight(id) {
      const song = songById.get(id);
      const hasOwn = song && (cards || withCover.includes(song));
      if (hasOwn && !slots.some((s) => s.dataset.key === keyOf(song))) {
        fill(nextSlot(), song);
        loadImages();
      }
      for (const slot of slots) slot.classList.toggle('on', Boolean(hasOwn) && slot.dataset.key === keyOf(song));
      art.classList.toggle('has-on', Boolean(hasOwn));
      line.textContent = song ? song.title : countText;
    }

    function setPhotos(list) {
      if (!list.length) return;
      const photo = el('div', 'stage-photo entering');
      let waiting = list.length;
      for (const { url } of list) {
        const img = el('img', '');
        img.alt = '';
        img.fetchPriority = 'low';
        img.addEventListener('load', () => {
          if (--waiting === 0) photo.classList.remove('entering');
        });
        img.addEventListener('error', () => {
          photo.remove();
          credit.remove();
        });
        img.src = url;
        photo.append(img);
      }
      backdrop.after(photo);
      credit.replaceChildren(...list.map(({ author, license, page }) => {
        const link = el('a', '', [author, license].filter(Boolean).join(', ') || 'Wikimedia Commons');
        link.href = page;
        link.target = '_blank';
        link.rel = 'noopener';
        return link;
      }));
    }

    art.append(title);
    next.append(art, credit);
    show(next);
    if (shown.length > count) {
      let upcoming = count;
      swapTimer = setInterval(() => {
        if (document.hidden || art.classList.contains('has-on')) return;
        const visible = new Set(slots.map((s) => s.dataset.key));
        while (visible.has(keyOf(shown[upcoming % shown.length]))) upcoming++;
        const song = shown[upcoming++ % shown.length];
        const slot = nextSlot();
        slot.classList.add('entering');
        setTimeout(() => {
          fill(slot, song);
          slot.classList.remove('entering');
          loadImages();
        }, 360);
      }, SWAP_MS);
    }
    current = { highlight, setPhotos };
    setPhotos(photos);
  }

  function redraw() {
    if (wide.matches && draw) draw();
    else {
      current = null;
      show(null);
    }
  }
  let resizeTimer;
  window.addEventListener('resize', () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(redraw, 200);
  });

  return {
    isWide: () => wide.matches,
    showDrift(covers) {
      draw = covers.length ? () => drawDrift(covers) : null;
      redraw();
    },
    showArtist(artist) {
      let photos = [];
      draw = artist.songs.length ? () => drawArtist(artist, photos) : null;
      redraw();
      const mine = draw;
      return (list) => {
        if (draw !== mine) return; // another artist by now
        photos = list;
        current?.setPhotos(list);
      };
    },
    highlight: (id) => current?.highlight(id),
    clear() {
      draw = null;
      redraw();
    },
  };
};
