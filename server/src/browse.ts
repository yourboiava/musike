import { YT, YTNodes, type Innertube } from "youtubei.js";
import { config } from "./config.js";
import { isLang, msg, tr, youtubeLang, type Lang } from "./i18n.js";
import { artistsNamed, releasesOf, type BrainzRelease } from "./brainz.js";
import { nextOf } from "./live.js";
import { MORE } from "./podcasts.js";
import { artistIdOf, radio, sized, suggestions, text, toTrack, tracksFrom, videoThumbs, withClient } from "./search.js";
import type { Track } from "./types.js";
import { ALBUM_ID, ARTIST_ID, HttpError, MIX_ID, VIDEO_ID, YT_PLAYLIST_ID } from "./types.js";

export { ALBUM_ID, ARTIST_ID, YT_PLAYLIST_ID };

export interface Genre {
  /** YouTube Music's opaque "params" for the genre page. */
  id: string;
  name: string;
}

export interface GenreArtist {
  id: string;
  name: string;
  /** Cover of one of their releases in this genre (artist photos would cost a request each). */
  thumb: string;
  art: string;
  /** A few of their songs in this genre, to recognize them by. */
  hits: string[];
}

export interface GenrePage {
  id: string;
  name: string;
  /** The first page of artists; more come from `genreArtists`. */
  artists: GenreArtist[];
  hasMoreArtists: boolean;
  tracks: Track[];
}

/** An album or single as a cover in a list (artist page, search). */
export interface AlbumCard {
  id: string;
  title: string;
  /** Empty on an artist's own page, where it goes without saying. */
  artist: string;
  year: string;
  thumb: string;
  art: string;
}

/** An artist as a search result. */
export interface ArtistCard {
  id: string;
  name: string;
  /** YouTube Music's own line, in the request's language: "Artist • 1.2M subscribers". */
  info: string;
  thumb: string;
  art: string;
}

export interface ArtistPage {
  id: string;
  name: string;
  description: string;
  banner: string;
  /** Top songs, most played first (YouTube Music's play counts), up to MAX_HITS. */
  tracks: Track[];
  albums: AlbumCard[];
  singles: AlbumCard[];
  /** The page's other shelves, in YouTube Music's order and with its (translated) titles. */
  shelves: ArtistShelf[];
  /** The artist's mix (their songs and similar artists', see `mix`), null when YouTube Music has none. */
  mix: string | null;
}

/**
 * A shelf of an artist page: videos (live performances too), playlists (featured on, by the artist) or artists.
 * `more`: its page on YouTube Music, with everything in it ("See all").
 */
export type ArtistShelf = { title: string; more?: MoreLink } & (
  | { kind: "videos"; tracks: Track[] }
  | { kind: "playlists"; playlists: PlaylistCard[] }
  | { kind: "artists"; artists: ArtistCard[] }
);

/** A YouTube Music playlist as a search result. */
export interface PlaylistCard {
  id: string;
  title: string;
  /** YouTube Music's own line, in the request's language: "Playlist • Someone • 1.2M views". */
  info: string;
  thumb: string;
  art: string;
}

/** A YouTube Music playlist and its tracks (the first page, up to MAX_PLAYLIST_TRACKS). */
export interface YtPlaylistPage {
  id: string;
  title: string;
  author: string;
  info: string;
  description: string;
  thumb: string;
  art: string;
  tracks: Track[];
}

export interface AlbumPage {
  id: string;
  title: string;
  artist: string;
  artistId: string | null;
  /** YouTube Music's own lines, in the request's language: "Album • 1991", "13 songs • 49 minutes". */
  kind: string;
  info: string;
  thumb: string;
  art: string;
  tracks: Track[];
  /** The album as a playlist (OLAK5uy_...): its address on YouTube, where albums have no page of their own. */
  playlistId?: string;
}


export const GENRE_ID = /^[\w-]{8,120}={0,2}$/;

const MINUTE = 60_000;
const ARTISTS_PAGE = 40;
/** Enough for anyone browsing; stops reading playlists after that. */
const MAX_ARTISTS = 600;
const PLAYLISTS_PER_ROUND = 4;
const MAX_GENRE_TRACKS = 150;
const MAX_HITS = 50;
const MAX_PLAYLIST_TRACKS = 200;

/** Time-boxed memo: these pages change slowly, and going back and forth between them should be instant. */
function cached<T>(ttl: number, load: (key: string) => Promise<T>): (key: string) => Promise<T> {
  const memo = new Map<string, { at: number; value: Promise<T> }>();
  return (key) => {
    const hit = memo.get(key);
    if (hit && Date.now() - hit.at < ttl) return hit.value;
    if (memo.size > 200) memo.delete(memo.keys().next().value!);
    const value = load(key);
    memo.set(key, { at: Date.now(), value });
    // Failures are not cached, so the next visit tries again.
    value.catch(() => memo.get(key)?.value === value && memo.delete(key));
    return value;
  };
}

// youtubei.js has no typed helper for the genre pages, so these responses are read defensively.
const browse = (yt: Innertube, payload: Record<string, unknown>): Promise<any> =>
  yt.actions.execute("/browse", { ...payload, client: "YTMUSIC", parse: true });

function shelvesOf(page: any): any[] {
  const root = typeof page?.contents?.item === "function" ? page.contents.item() : page?.contents;
  return root?.tabs?.[0]?.content?.contents ?? [];
}

const itemsOf = (shelf: any): any[] => shelf?.contents ?? shelf?.items ?? [];

function imagesOf(item: any): { thumb: string; art: string } {
  const thumbs = item?.thumbnail?.contents ?? item?.thumbnail ?? item?.thumbnails ?? [];
  const url: string | undefined = Array.isArray(thumbs) ? thumbs[0]?.url : undefined;
  return { thumb: sized(url, 240), art: sized(url, 544) };
}

/** Same song twice (another upload, a playlist repeat) only shows once. */
function uniqueTracks(tracks: (Track | null)[]): Track[] {
  const seen = new Set<string>();
  return tracks.filter((t): t is Track => {
    if (!t) return false;
    const key = `${t.title}|${t.artist}`.toLocaleLowerCase("pt-BR");
    if (seen.has(t.id) || seen.has(key)) return false;
    seen.add(t.id);
    seen.add(key);
    return true;
  });
}

/** [[a1, a2], [b1]] → [a1, b1, a2] */
function roundRobin<T>(lists: T[][]): T[] {
  const out: T[] = [];
  for (let i = 0; lists.some((l) => i < l.length); i++) for (const l of lists) if (i < l.length) out.push(l[i]!);
  return out;
}

/** "Céu Azul (Ao Vivo)" → "Céu Azul": enough to recognize the song in a short preview. */
const bareTitle = (title: string) => title.replace(/\s*[([].*?[)\]]/g, "").trim() || title;

// Pages are cached per language: YouTube Music words genre names and bios in the session's language.
const keyOf = (lang: Lang, id = "") => `${lang}|${id}`;
function parseKey(key: string): { lang: Lang; id: string } {
  const [lang = "", ...rest] = key.split("|");
  return { lang: isLang(lang) ? lang : "en", id: rest.join("|") };
}

/** A grid of buttons (genres, or moods) as plain id/name pairs: opened the same way either kind. */
const buttonList = (grid: any): Genre[] =>
  itemsOf(grid)
    .map((b: any) => ({ id: String(b.endpoint?.payload?.params ?? ""), name: text(b.button_text ?? b.title) }))
    .filter((g: Genre) => GENRE_ID.test(g.id) && g.name);

/**
 * One page holds both grids ("Moods & moments" then "Genres"): fetched once and split here, so `genres()` and
 * `moods()` share the same cache instead of asking YouTube twice for the same page.
 */
const moodsAndGenres = cached(6 * 60 * MINUTE, async (key): Promise<{ genres: Genre[]; moods: Genre[] }> => {
  const { lang } = parseKey(key);
  const page = await withClient((yt) => browse(yt, { browseId: "FEmusic_moods_and_genres" }), lang).catch(() => {
    throw new HttpError(502, msg("genresUnavailable"));
  });
  const grids = shelvesOf(page);
  // The page has "moods" then "genres"; match the genres title in any language, falling back to the last grid.
  const genreGrid = grids.find((g) => /g[eéê]ne?r/i.test(text(g.header?.title ?? g.title))) ?? grids.at(-1);
  const moodGrid = grids.find((g) => g !== genreGrid) ?? grids[0];
  return { genres: buttonList(genreGrid), moods: buttonList(moodGrid) };
});

export const genres = async (lang: Lang) => (await moodsAndGenres(keyOf(lang))).genres;
/** A mood opens like a genre: same id shape, same `genre()` page. */
export const moods = async (lang: Lang) => (await moodsAndGenres(keyOf(lang))).moods;

async function playlistItems(id: string, limit: number, lang: Lang): Promise<any[]> {
  try {
    const list = await withClient((yt) => yt.music.getPlaylist(id), lang);
    return ((list as any).items ?? (list as any).contents ?? []).slice(0, limit);
  } catch {
    return [];
  }
}

/**
 * Ranks the artists credited on `sources` by how often they show up (times the source's weight),
 * skipping the ones already `known`. Channels that are not artist pages (labels, uploaders) are left out.
 */
function rankArtists(sources: { items: any[]; weight: number; hits: boolean }[], known: Set<string>): GenreArtist[] {
  const ranked = new Map<string, GenreArtist & { score: number }>();
  for (const { items, weight, hits } of sources) {
    for (const item of items) {
      const hit = hits ? bareTitle(text(item.title)) : "";
      for (const a of item.artists ?? []) {
        const pageType = a?.endpoint?.payload?.browseEndpointContextSupportedConfigs?.browseEndpointContextMusicConfig?.pageType;
        if (!ARTIST_ID.test(a?.channel_id ?? "") || known.has(a.channel_id)) continue;
        if (pageType && pageType !== "MUSIC_PAGE_TYPE_ARTIST") continue;
        let entry = ranked.get(a.channel_id);
        if (!entry) {
          entry = { id: a.channel_id, name: text(a.name), ...imagesOf(item), hits: [], score: 0 };
          ranked.set(a.channel_id, entry);
        }
        entry.score += weight;
        if (hit && entry.hits.length < 3 && !entry.hits.includes(hit)) entry.hits.push(hit);
      }
    }
  }
  return [...ranked.values()]
    .filter((a) => a.name)
    .sort((a, b) => b.score - a.score)
    .map(({ score: _, ...a }) => a);
}

/** What a genre has turned up so far. "Load more" keeps reading its playlists for artists not seen yet. */
interface GenreState {
  page: GenrePage;
  /** Every artist found so far, in a fixed order: later pages append, never reshuffle earlier ones. */
  pool: GenreArtist[];
  /** Playlists not read yet. */
  queue: string[];
  lang: Lang;
  extending?: Promise<void>;
}

/**
 * A genre's songs and the artists behind them. The page lists ~50 songs, playlists and albums;
 * two editorial playlists widen the song list (and are all there is for pages like "Décadas").
 */
const genreState = cached(30 * MINUTE, async (key): Promise<GenreState> => {
  const { lang, id } = parseKey(key);
  const [all, page] = await Promise.all([
    genres(lang).catch(() => [] as Genre[]),
    withClient((yt) => browse(yt, { browseId: "FEmusic_moods_and_genres_category", params: id }), lang).catch(() => {
      throw new HttpError(502, msg("genreUnavailable"));
    }),
  ]);
  const shelves = shelvesOf(page);
  const items = shelves.flatMap(itemsOf);
  const songs = items.filter((i) => i.item_type === "song");
  const albums = items.filter((i) => i.item_type === "album");

  // One playlist from each shelf in turn (so "Décadas" mixes decades), editorial ("RDCLAK...") before
  // community ones, which are hit and miss.
  const perShelf = shelves.map((s) => itemsOf(s).filter((i) => i.item_type === "playlist" && typeof i.id === "string"));
  const editorial = (p: any) => /RDCLAK/.test(p.id);
  const playlists = [
    ...new Set(
      [...roundRobin(perShelf.map((list) => list.filter(editorial))), ...roundRobin(perShelf.map((list) => list.filter((p) => !editorial(p))))].map(
        (p): string => p.id,
      ),
    ),
  ];
  const first = songs.length >= 10 ? 2 : 4;
  const fromPlaylists = (await Promise.all(playlists.slice(0, first).map((p) => playlistItems(p, 60, lang)))).flat();

  const tracks = uniqueTracks([...songs, ...fromPlaylists].map((i) => toTrack(i, "song"))).slice(0, MAX_GENRE_TRACKS);
  if (!tracks.length && !albums.length) throw new HttpError(404, msg("genreEmpty"));

  // The genre's own song and album shelves weigh more than playlists.
  const pool = rankArtists(
    [
      { items: songs, weight: 2, hits: true },
      { items: albums, weight: 2, hits: false },
      { items: fromPlaylists, weight: 1, hits: true },
    ],
    new Set(),
  );
  // More artists come from the remaining editorial playlists; community ones only when there is nothing else.
  const rest = playlists.slice(first);
  const queue = rest.some((p) => /RDCLAK/.test(p)) ? rest.filter((p) => /RDCLAK/.test(p)) : rest;

  return {
    page: {
      id,
      name: all.find((g) => g.id === id)?.name ?? "",
      artists: pool.slice(0, ARTISTS_PAGE),
      hasMoreArtists: pool.length > ARTISTS_PAGE || queue.length > 0,
      tracks,
    },
    pool,
    queue,
    lang,
  };
});

export const genre = async (id: string, lang: Lang): Promise<GenrePage> => (await genreState(keyOf(lang, id))).page;

/** Reads the next few playlists of the genre and appends the artists they bring. */
async function extend(state: GenreState): Promise<void> {
  const batch = state.queue.splice(0, PLAYLISTS_PER_ROUND);
  const items = (await Promise.all(batch.map((p) => playlistItems(p, 100, state.lang)))).flat();
  state.pool.push(...rankArtists([{ items, weight: 1, hits: true }], new Set(state.pool.map((a) => a.id))));
  if (state.pool.length >= MAX_ARTISTS) state.queue.length = 0;
}

/** The next page of a genre's artists, reading more of its playlists when the ones found so far run out. */
export async function genreArtists(id: string, offset: number, lang: Lang): Promise<{ artists: GenreArtist[]; hasMore: boolean }> {
  const state = await genreState(keyOf(lang, id));
  // A few rounds at most per request, so a run of playlists with no new names can't stall it.
  for (let round = 0; round < 5 && state.pool.length < offset + ARTISTS_PAGE && state.queue.length; round++) {
    // Two "load more" taps at once share the same read instead of skipping playlists.
    state.extending ??= extend(state).finally(() => (state.extending = undefined));
    await state.extending;
  }
  return {
    artists: state.pool.slice(offset, offset + ARTISTS_PAGE),
    hasMore: state.pool.length > offset + ARTISTS_PAGE || state.queue.length > 0,
  };
}

/** An artist's most played songs (the "Top songs" shelf, expanded to its full list). */
function albumCard(item: any): AlbumCard | null {
  const id = typeof item?.id === "string" ? item.id : "";
  if (!ALBUM_ID.test(id)) return null;
  const subtitle = text(item.subtitle);
  const artists: string[] = (item.artists ?? []).map((a: { name?: string }) => text(a?.name)).filter(Boolean);
  return {
    id,
    title: text(item.title),
    artist: artists.join(", ") || text(item.author?.name),
    year: String(item.year ?? subtitle.match(/\b(19|20)\d\d\b/)?.[0] ?? ""),
    ...imagesOf(item),
  };
}

const albumCards = (items: any[]) => items.map(albumCard).filter((a): a is AlbumCard => !!a && !!a.title);

/** Every album of an artist: the page shows ten, its "more" link opens the whole discography. */
async function allAlbums(shelf: any, lang: Lang): Promise<AlbumCard[]> {
  const shown = albumCards(itemsOf(shelf));
  const more = shelf?.header?.more_content?.endpoint?.payload;
  if (!more?.browseId) return shown;
  try {
    const page = await withClient((yt) => browse(yt, { browseId: more.browseId, params: more.params }), lang);
    const all = albumCards(page.contents_memo?.get("MusicTwoRowItem") ?? []);
    return all.length >= shown.length ? all : shown;
  } catch {
    return shown;
  }
}

/**
 * A count as YouTube Music words it, in English or Portuguese: "235M plays", "1.2K", "1,2 mi de reproduções",
 * "3,4 mil", "1,234 plays". Undefined when there is no number.
 */
export function parseCount(s: string): number | undefined {
  const m = /(\d+(?:[.,]\d+)*)\s*(mld|mln|mil|mi|bi|k|m|b)?(?![\p{L}])/iu.exec(s);
  if (!m) return undefined;
  const scale: Record<string, number> = { k: 1e3, mil: 1e3, m: 1e6, mi: 1e6, mln: 1e6, b: 1e9, bi: 1e9, mld: 1e9 };
  const unit = m[2]?.toLowerCase();
  // With a unit the separator is a decimal point ("1.2M", "1,2 mi"); without one it groups thousands ("1,234").
  const n = unit ? Number(m[1].replace(",", ".")) * scale[unit] : Number(m[1].replace(/[.,]/g, ""));
  return Number.isFinite(n) ? n : undefined;
}

/** The play count column of a top-songs row: the one that starts with a number and links nowhere. */
function playsOf(item: any): string | undefined {
  for (const col of (item?.flex_columns ?? []).slice(1)) {
    const runs: any[] = col?.title?.runs ?? [];
    const words = text(col?.title).trim();
    if (/^\d/.test(words) && !runs.some((r) => r?.endpoint)) return words;
  }
  return undefined;
}

/** Most played first; tracks without a count keep their place after the counted ones. */
export function byPlays(tracks: Track[]): Track[] {
  return tracks
    .map((t, i) => ({ t, i, n: t.plays ? (parseCount(t.plays) ?? -1) : -1 }))
    .sort((a, b) => b.n - a.n || a.i - b.i)
    .map((x) => x.t);
}

function videoTrack(item: any): Track | null {
  const id = item?.id;
  if (typeof id !== "string" || !VIDEO_ID.test(id)) return null;
  const title = text(item.title);
  if (!title) return null;
  const subtitle = text(item.subtitle);
  return {
    id,
    title,
    artist: text(item.author?.name) || subtitle.split(" • ")[0] || "",
    artistId: ARTIST_ID.test(item.author?.channel_id ?? "") ? item.author.channel_id : undefined,
    duration: 0,
    ...videoThumbs(id),
    kind: "video",
  };
}

function playlistCard(item: any): PlaylistCard | null {
  const raw = typeof item?.id === "string" ? item.id : "";
  const id = raw.startsWith("VL") ? raw : `VL${raw}`;
  const title = text(item?.title);
  if (!YT_PLAYLIST_ID.test(id) || !title) return null;
  return { id, title, info: text(item.subtitle), ...imagesOf(item) };
}

function artistCard(item: any): ArtistCard | null {
  const id = item?.id;
  const name = text(item?.title ?? item?.name);
  if (typeof id !== "string" || !ARTIST_ID.test(id) || !name) return null;
  return { id, name, info: text(item.subtitle), ...imagesOf(item) };
}

/**
 * The carousels of an artist page other than its releases, told apart by what they hold (titles are translated).
 * Podcasts, episodes and anything else are left out.
 */
export function artistShelves(sections: any[]): ArtistShelf[] {
  const shelves: ArtistShelf[] = [];
  for (const s of sections ?? []) {
    if (s?.type !== "MusicCarouselShelf") continue;
    const items = itemsOf(s);
    const title = text(s.header?.title);
    if (!items.length || !title) continue;
    const types = new Set(items.map((i: any) => i?.item_type));
    const only = (t: string) => types.size === 1 && types.has(t);
    if (only("album")) continue;
    const more = moreOf(s);
    const base = { title, ...(more ? { more } : {}) };
    if (only("playlist")) {
      const playlists = items.map(playlistCard).filter((p): p is PlaylistCard => !!p);
      if (playlists.length) shelves.push({ ...base, kind: "playlists", playlists });
    } else if (only("artist")) {
      const artists = items.map(artistCard).filter((a): a is ArtistCard => !!a);
      if (artists.length) shelves.push({ ...base, kind: "artists", artists });
    } else if ([...types].every((t) => t === "video" || t === "song")) {
      const tracks = items.map(videoTrack).filter((t): t is Track => !!t);
      if (tracks.length) shelves.push({ ...base, kind: "videos", tracks });
    }
  }
  return shelves;
}

/** An artist's songs as their shelf lists them, most played first. */
const shelfSongs = (items: any[]): Track[] =>
  byPlays(
    uniqueTracks(
      items.map((i) => {
        const track = toTrack(i, "song");
        const plays = playsOf(i);
        return track && plays ? { ...track, plays } : track;
      }),
    ),
  );

/** An artist's songs, most played first: the page's shelf shows 5, its "show all" link is a playlist with them all. */
async function rankedSongs(page: any, lang: Lang): Promise<Track[]> {
  const shelf: any = page.sections.find((s: any) => s.type === "MusicShelf");
  const fullList = shelf?.endpoint?.payload?.browseId;
  const more = typeof fullList === "string" && fullList.startsWith("VL") ? await playlistItems(fullList, MAX_HITS * 2, lang) : [];
  return shelfSongs(more.length ? more : itemsOf(shelf)).slice(0, MAX_HITS);
}

const artistSongsOf = cached(30 * MINUTE, async (key): Promise<Track[]> => {
  const { lang, id } = parseKey(key);
  return rankedSongs(await withClient((yt) => yt.music.getArtist(id), lang), lang);
});
/**
 * The same songs as the artist's page, without the rest of it (albums, live videos, related artists, MusicBrainz):
 * for "Discover your artists", which reads only these.
 */
export const artistSongs = (id: string, lang: Lang) => artistSongsOf(keyOf(lang, id));

const artistPage = cached(30 * MINUTE, async (key): Promise<ArtistPage> => {
  const { lang, id } = parseKey(key);
  const page = await withClient((yt) => yt.music.getArtist(id), lang).catch(() => {
    throw new HttpError(502, msg("artistUnavailable"));
  });
  const header: any = page.header;
  // Album shelves are told apart by what they hold, not by their (translated) titles: albums come first, then singles.
  const releaseShelves: any[] = page.sections.filter((s: any) => itemsOf(s).some((i) => i.item_type === "album"));
  const [tracks, albums] = await Promise.all([
    rankedSongs(page, lang),
    releaseShelves[0] ? allAlbums(releaseShelves[0], lang) : Promise.resolve([]),
  ]);
  const banner = (header?.thumbnail?.contents ?? header?.thumbnail ?? [])[0]?.url;
  const name = text(header?.title);
  if (!name && !tracks.length) throw new HttpError(404, msg("artistNotFound"));
  // The header's "Radio" button: the same mix YouTube lists among the artist's results ("Mix - Name").
  const mixId = header?.start_radio_button?.endpoint?.payload?.playlistId;
  const mix = typeof mixId === "string" && MIX_ID.test(mixId) ? mixId : null;
  const shelves = artistShelves(page.sections);
  // YouTube Music leaves out "Live performances" and "Fans might also like" for many artists: made here instead.
  // Live: a second shelf of videos (the first is the music videos); its title can't tell, it's translated.
  const [live, fans] = await Promise.all([
    shelves.filter((s) => s.kind === "videos").length < 2 ? liveVideos(id, name, lang) : null,
    shelves.some((s) => s.kind === "artists") || !mix ? null : fansAlsoLike(id, mix, lang),
  ]);
  if (live) {
    const after = shelves.findIndex((s) => s.kind === "videos");
    shelves.splice(after + 1, 0, { kind: "videos", title: tr(lang, msg("liveShelf")), tracks: live });
  }
  if (fans) shelves.push({ kind: "artists", title: tr(lang, msg("fansShelf")), artists: fans });
  return {
    id,
    name,
    description: text(header?.description),
    banner: typeof banner === "string" && banner.startsWith("https://") ? banner : "",
    tracks,
    albums,
    singles: releaseShelves[1] ? albumCards(itemsOf(releaseShelves[1])) : [],
    shelves,
    mix,
  };
});

/** `more` for the first page of YouTube's search, after YouTube Music's own list. */
const SEARCH_START = "search-start";

/**
 * An artist's videos (or live performances) in full, a page at a time: YouTube Music's own list first (the shelf's
 * "See all"), then YouTube's search for the artist, as long as it finds more. The artist's channel on YouTube Music
 * is a "Topic" one, with no videos tab to read instead.
 */
export async function artistVideos(id: string, kind: "videos" | "live", lang: Lang, more?: string): Promise<{ tracks: Track[]; more?: string }> {
  if (more !== undefined && more !== SEARCH_START && !MORE.test(more)) throw new HttpError(400, msg("emptyQuery"));
  const page = await artistPage(keyOf(lang, id));
  if (!more) {
    // The live shelf is the second shelf of videos (the one made here too, when YouTube Music has none).
    const shelf = page.shelves.filter((s) => s.kind === "videos")[kind === "live" ? 1 : 0];
    const shown = shelf?.kind === "videos" ? shelf.tracks : [];
    const link = shelf?.more;
    const all = !link
      ? shown
      : link.browseId.startsWith("VL")
        ? (await ytPlaylist(link.browseId, lang).catch(() => null))?.tracks
        : await moreSection(link, lang).then((s) => (s.kind === "tracks" ? s.items : null), () => null);
    return { tracks: all && all.length >= shown.length ? all : shown, more: page.name ? SEARCH_START : undefined };
  }
  const query = kind === "live" ? `${page.name} live` : page.name;
  const r: any = await withClient(
    async (yt) =>
      more === SEARCH_START
        ? yt.search(query, { type: "video" })
        : new YT.Search(yt.actions, await yt.actions.execute("/search", { continuation: more, parse: true }), true),
    lang,
  );
  const key = page.name.toLocaleLowerCase();
  const tracks = (r?.videos ?? [])
    .map((v: any) => toTrack(v, "video"))
    .filter(
      (t: Track | null): t is Track =>
        !!t &&
        (t.artistId === id || t.artist.toLocaleLowerCase().includes(key) || t.title.toLocaleLowerCase().includes(key)) &&
        (kind === "live") === LIVE_TITLE.test(t.title),
    );
  return { tracks, more: nextOf(r?.page) };
}

/** Titles of live recordings, in the languages YouTube's uploads use. */
const LIVE_TITLE = /\b(live|dal vivo|ao vivo|en vivo|en directo|en concert|unplugged|concert|concerto|session)\b/i;
/** Fewer than this and the made-up shelf isn't worth showing. */
const MIN_SHELF = 3;

/** An artist's live performances, searched for: videos with a live title naming them, their own first. Null when too few. */
async function liveVideos(id: string, name: string, lang: Lang): Promise<Track[] | null> {
  if (!name) return null;
  const found = await withClient((yt) => yt.music.search(`${name} live`, { type: "video" }), lang).catch(() => null);
  const key = name.toLocaleLowerCase();
  const own = (t: Track) => t.artistId === id || t.artist.toLocaleLowerCase().includes(key);
  const tracks = (found ? tracksFrom(found, "video") : [])
    .filter((t) => LIVE_TITLE.test(t.title) && (own(t) || t.title.toLocaleLowerCase().includes(key)))
    .sort((a, b) => Number(own(b)) - Number(own(a)));
  return tracks.length >= MIN_SHELF ? tracks : null;
}

/** Most played alongside the artist in their mix: the artists it plays most, as YouTube's radio picks them. */
async function fansAlsoLike(id: string, mixId: string, lang: Lang): Promise<ArtistCard[] | null> {
  const tracks = await mix(mixId, lang).catch(() => []);
  const seen = new Map<string, ArtistCard & { n: number }>();
  for (const t of tracks) {
    if (!t.artistId || t.artistId === id) continue;
    const hit = seen.get(t.artistId);
    if (hit) hit.n++;
    else seen.set(t.artistId, { id: t.artistId, name: t.artist.split(/, | & /)[0]!, info: "", thumb: t.thumb, art: t.art, n: 1 });
  }
  const artists = [...seen.values()].sort((a, b) => b.n - a.n).slice(0, 10).map(({ n: _n, ...a }) => a);
  return artists.length >= MIN_SHELF ? artists : null;
}

// ---- Release years ------------------------------------------------------------------------------------------
// YouTube Music dates a reissue (a remaster, a deluxe edition) by the reissue: MusicBrainz knows the first release.

/** "Bollicine 40° RPLAY Special Edition (Remastered 2023)" -> "bollicine 40° rplay special edition" */
const plainTitle = (s: string) =>
  s
    .toLocaleLowerCase()
    .replace(/[‘’ʼ`]/g, "'")
    .replace(/\s*[([].*?[)\]]/g, "")
    .replace(/\s+/g, " ")
    .trim();
/** What a reissue adds after the title: "Special Edition", "40th Anniversary", "Deluxe", "Remastered 2011"... */
const EDITION =
  /^(?:[\s\-–—:,.]|\d+(?:°|º|th|st|nd|rd)?|anniversary|anniversario|special|speciale|deluxe|edition|edizione|expanded|remaster(?:ed)?|rimasterizzato|version|versione|super|collector'?s|legacy|bonus|tracks?|reissue|rplay|disc|disk|cd)*$/i;

type Dated = { title: string; year: number };

/** The year a release first came out: of the release groups it is (or is an edition of), the earliest. */
export function firstYear(title: string, releases: readonly Dated[]): number | undefined {
  const t = plainTitle(title);
  let best: number | undefined;
  for (const r of releases) {
    if (!r.title || !t.startsWith(r.title)) continue;
    const rest = t.slice(r.title.length);
    if (rest && !/^[\s\-–—:,.]/.test(rest)) continue;
    if (!EDITION.test(rest)) continue;
    best = best === undefined ? r.year : Math.min(best, r.year);
  }
  return best;
}

/** Each card dated by its first release where that is earlier, newest first again. */
export function withFirstYears(cards: AlbumCard[], releases: readonly Dated[]): AlbumCard[] {
  return cards
    .map((c) => {
      const y = firstYear(c.title, releases);
      return y && (!Number(c.year) || y < Number(c.year)) ? { ...c, year: String(y) } : c;
    })
    .sort((a, b) => (Number(b.year) || 0) - (Number(a.year) || 0));
}

const sameName = (a: string, b: string) => a.localeCompare(b, undefined, { sensitivity: "base" }) === 0;

/** The releases of the MusicBrainz artist named so (the best match), titles made plain for `firstYear`. */
const releaseYears = cached(7 * 24 * 60 * MINUTE, async (name): Promise<Dated[]> => {
  const found = (await artistsNamed(name, 5)).find((a) => sameName(a.name, name));
  if (!found) return [];
  return (await releasesOf(found.id)).map((r: BrainzRelease) => ({ title: plainTitle(r.title), year: r.year }));
});

/** How long an artist page waits for MusicBrainz the first time; later visits find the years cached. */
const YEARS_WAIT_MS = 2500;

/** The artist's albums and singles dated by their first release. Untouched when MusicBrainz is slow or knows another artist. */
async function datedByFirstRelease(page: ArtistPage): Promise<ArtistPage> {
  if (!page.name) return page;
  const timer = new Promise<null>((done) => setTimeout(done, YEARS_WAIT_MS, null));
  const releases = await Promise.race([releaseYears(page.name).catch(() => null), timer]);
  if (!releases?.length) return page;
  // Same name, another artist: none of the titles match.
  const titles = new Set(releases.map((r) => r.title));
  if (![...page.albums, ...page.singles].some((c) => titles.has(plainTitle(c.title)))) return page;
  return { ...page, albums: withFirstYears(page.albums, releases), singles: withFirstYears(page.singles, releases) };
}

/** An artist's mix: its tracks, as YouTube Music's player would queue them (about 50). */
const mixPage = cached(30 * MINUTE, async (key): Promise<Track[]> => {
  const { lang, id } = parseKey(key);
  const res: any = await withClient(
    (yt) => new YTNodes.NavigationEndpoint({ watchPlaylistEndpoint: { playlistId: id } }).call(yt.actions, { client: "YTMUSIC", parse: true }),
    lang,
  ).catch(() => {
    throw new HttpError(502, msg("artistUnavailable"));
  });
  const items: any[] = res?.contents_memo?.getType(YTNodes.PlaylistPanel)?.[0]?.contents ?? [];
  return uniqueTracks(items.map((i) => toTrack(i?.type === "PlaylistPanelVideoWrapper" ? i.primary : i, "song")));
});

export const mix = (id: string, lang: Lang) => mixPage(keyOf(lang, id));

export const artist = async (id: string, lang: Lang) => datedByFirstRelease(await artistPage(keyOf(lang, id)));

/** An album's tracks in order. Its tracks carry no cover or artist of their own: they get the album's. */
const albumPage = cached(60 * MINUTE, async (key): Promise<AlbumPage> => {
  const { lang, id } = parseKey(key);
  const album: any = await withClient((yt) => yt.music.getAlbum(id), lang).catch(() => {
    throw new HttpError(502, msg("albumUnavailable"));
  });
  const header = album.header;
  const title = text(header?.title);
  const artistRuns: any[] = header?.strapline_text_one?.runs ?? [];
  const artist = text(header?.strapline_text_one) || text(header?.author?.name);
  const artistId: string | null = artistRuns.map((r) => r?.endpoint?.payload?.browseId).find((b) => ARTIST_ID.test(b ?? "")) ?? null;
  const cover = imagesOf(header);
  const tracks = (album.contents ?? [])
    .filter((i: any) => typeof i?.id === "string" && VIDEO_ID.test(i.id))
    .map(
      (i: any): Track => ({
        id: i.id,
        title: text(i.title) || "Untitled",
        artist: (i.artists ?? []).map((a: { name?: string }) => text(a?.name)).filter(Boolean).join(", ") || artist,
        album: title,
        artistId: artistIdOf(i.artists) ?? artistId ?? undefined,
        albumId: id,
        duration: i.duration?.seconds ?? 0,
        thumb: sized(cover.art, 120),
        art: cover.art,
        kind: "song",
      }),
    );
  if (!title && !tracks.length) throw new HttpError(404, msg("albumNotFound"));
  const playlistId = /[?&]list=(OLAK5uy_[\w-]{10,60})/.exec(String(album.url ?? ""))?.[1];
  return {
    id,
    title,
    artist,
    artistId,
    kind: text(header?.subtitle),
    info: text(header?.second_subtitle),
    thumb: cover.thumb,
    art: cover.art,
    tracks,
    ...(playlistId ? { playlistId } : {}),
  };
});

export const album = (id: string, lang: Lang) => albumPage(keyOf(lang, id));

/**
 * The albums in a search response, from every shelf, each once. The album shelf isn't always the first section:
 * a "did you mean" or "showing results for" box, or a top-result card, can come before it.
 */
export function albumResults(result: any): AlbumCard[] {
  const seen = new Set<string>();
  const items = (Array.isArray(result?.contents) ? result.contents : []).flatMap(itemsOf);
  return albumCards(items).filter((a) => !seen.has(a.id) && !!seen.add(a.id));
}

export async function searchAlbums(query: string, lang: Lang): Promise<AlbumCard[]> {
  return albumResults(await withClient((yt) => yt.music.search(query, { type: "album" }), lang));
}

/** The artists in a search response, from every shelf, each once. */
export function artistCards(result: any): ArtistCard[] {
  const seen = new Set<string>();
  const cards: ArtistCard[] = [];
  for (const item of (Array.isArray(result?.contents) ? result.contents : []).flatMap(itemsOf)) {
    const id = item?.id;
    if (item?.item_type !== "artist" || typeof id !== "string" || !ARTIST_ID.test(id) || seen.has(id)) continue;
    const name = text(item.name);
    if (!name) continue;
    seen.add(id);
    cards.push({ id, name, info: text(item.subtitle), ...imagesOf(item) });
  }
  return cards;
}

export async function searchArtists(query: string, lang: Lang): Promise<ArtistCard[]> {
  return artistCards(await withClient((yt) => yt.music.search(query, { type: "artist" }), lang));
}

/** The artists a person searching means: searchArtists, widened for a name typed in part. */
export async function findArtists(query: string, lang: Lang): Promise<ArtistCard[]> {
  const find = (q: string) => searchArtists(q, lang);
  const plain = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
  const want = plain(query);
  // Words still being typed ("mesh"): YouTube Music finds artists by whole names, so the searches it would suggest
  // ("meshuggah") are asked too. Their artists whose name starts with what was typed come first.
  const [own, more] = await Promise.all([
    find(query),
    suggestions(query, lang)
      .then((list) => list.filter((x) => plain(x) !== want).slice(0, ARTIST_SUGGESTIONS))
      .then((list) => Promise.all(list.map((x) => find(x).catch(() => []))))
      .catch(() => [] as ArtistCard[][]),
  ]);
  // First what was typed, then the artist each suggestion is about, then names starting with it, then the rest.
  const starts = (a: ArtistCard) => plain(a.name).startsWith(want);
  const tops = more.map((list) => list[0]).filter((a): a is ArtistCard => !!a);
  const rest = [...own.slice(1), ...more.flatMap((list) => list.slice(1))];
  const seen = new Set<string>();
  return [...own.slice(0, 1), ...tops, ...rest.filter(starts), ...rest.filter((a) => !starts(a))].filter((a) => !seen.has(a.id) && !!seen.add(a.id));
}
/** How many of YouTube Music's suggestions for a search are searched for artists too. */
const ARTIST_SUGGESTIONS = 2;

/** The playlists in a search response, from every shelf, each once. */
export function playlistResults(result: any): PlaylistCard[] {
  const seen = new Set<string>();
  const cards: PlaylistCard[] = [];
  for (const item of (Array.isArray(result?.contents) ? result.contents : []).flatMap(itemsOf)) {
    const id = item?.id;
    if (item?.item_type !== "playlist" || typeof id !== "string" || !YT_PLAYLIST_ID.test(id) || seen.has(id)) continue;
    const title = text(item.title);
    if (!title) continue;
    seen.add(id);
    // youtubei.js gives playlists no subtitle of their own: it's the row's second column.
    cards.push({ id, title, info: text(item.subtitle) || text(item.flex_columns?.[1]?.title), ...imagesOf(item) });
  }
  return cards;
}

export async function searchPlaylists(query: string, lang: Lang): Promise<PlaylistCard[]> {
  return playlistResults(await withClient((yt) => yt.music.search(query, { type: "playlist" }), lang));
}

/** A playlist's header and tracks, as YouTube Music lists them (songs and videos alike). */
export function ytPlaylistOf(id: string, list: any): YtPlaylistPage {
  const header = list?.header;
  const items: any[] = (list?.items ?? list?.contents ?? []).slice(0, MAX_PLAYLIST_TRACKS);
  const tracks = uniqueTracks(items.map((i) => toTrack(i, i?.item_type === "video" ? "video" : "song")));
  const title = text(header?.title);
  if (!title && !tracks.length) throw new HttpError(404, msg("playlistNotFound"));
  return {
    id,
    title,
    author: text(header?.strapline_text_one) || text(header?.author?.name),
    info: text(header?.second_subtitle) || text(header?.subtitle),
    description: text(header?.description?.description ?? header?.description),
    ...imagesOf(header),
    tracks,
  };
}

const ytPlaylistPage = cached(30 * MINUTE, async (key): Promise<YtPlaylistPage> => {
  const { lang, id } = parseKey(key);
  const list = await withClient((yt) => yt.music.getPlaylist(id), lang).catch(() => {
    throw new HttpError(502, msg("ytPlaylistUnavailable"));
  });
  return ytPlaylistOf(id, list);
});

export const ytPlaylist = (id: string, lang: Lang) => ytPlaylistPage(keyOf(lang, id));

// ---- Discover (Home) -------------------------------------------------------------------------------------------
// From Ernani1234/musike#54: the catalog's own picks on Home, for an empty library most of all.

/**
 * A shelf's "See all" on YouTube Music: the page it opens (moreSection reads it in full). A VL... browseId is a
 * playlist: the app opens it as one.
 */
export interface MoreLink {
  browseId: string;
  params?: string;
}

/** `more`: the shelf's page on YouTube Music, with everything in it; `genreId`: a mood's own page (the moods). */
type Shelf = { title: string; more?: MoreLink; genreId?: string };
/** `cover`: words written over the tile's picture (the charts' songs: which chart). */
export type HomeSection = Shelf & { cover?: string } &
  (
    | { kind: "tracks"; items: Track[] }
    | { kind: "albums"; items: AlbumCard[] }
    | { kind: "playlists"; items: PlaylistCard[] }
    | { kind: "artists"; items: ArtistCard[] }
  );

// UC...: an artist page with params, as its "Live performances" and "Playlists" open.
const MORE_BROWSE = /^(FEmusic_[a-z_]{3,60}|VL[\w-]{10,80}|MPSP[\w-]{10,80}|UC[\w-]{22})$/;
const MORE_PARAMS = /^[\w%=-]{1,600}$/;
export const isMoreLink = (v: { browseId?: unknown; params?: unknown }): v is MoreLink =>
  typeof v.browseId === "string" &&
  MORE_BROWSE.test(v.browseId) &&
  (v.params === undefined || (typeof v.params === "string" && MORE_PARAMS.test(v.params)));

/** The "More" of a carousel's header, or a list shelf's own link: where YouTube Music's "See all" goes. */
function moreOf(shelf: any): MoreLink | undefined {
  const p = shelf?.header?.more_content?.endpoint?.payload ?? shelf?.endpoint?.payload ?? shelf?.bottom_button?.endpoint?.payload;
  const link = { browseId: p?.browseId, ...(typeof p?.params === "string" ? { params: p.params } : {}) };
  return isMoreLink(link) ? link : undefined;
}

/** What a page of mixed items is: the kind most of them are, the others left out. */
function sectionOf(title: string, items: any[], more?: MoreLink): HomeSection | null {
  const count = (types: string[]) => items.filter((i) => types.includes(i?.item_type)).length;
  const tally = [
    ["tracks", count(["song", "video"])],
    ["albums", count(["album"])],
    ["playlists", count(["playlist"])],
    ["artists", count(["artist"])],
  ] as const;
  const [kind, n] = [...tally].sort((a, b) => b[1] - a[1])[0]!;
  if (!n) return null;
  const base = { title, ...(more ? { more } : {}) };
  if (kind === "tracks") {
    const tracks = uniqueTracks(items.map((i) => toTrack(i, i?.item_type === "video" ? "video" : "song")));
    return tracks.length ? { ...base, kind, items: tracks } : null;
  }
  if (kind === "albums") return { ...base, kind, items: items.map(albumCard).filter((c): c is AlbumCard => !!c) };
  if (kind === "playlists") return { ...base, kind, items: items.map(playlistCard).filter((c): c is PlaylistCard => !!c) };
  return { ...base, kind, items: items.map((i) => artistCard(i) ?? chartArtist(i)).filter((c): c is ArtistCard => !!c) };
}

/** At most this many items on a "See all" page (a few continuation pages). */
const MAX_MORE = 150;
const MORE_ROUNDS = 4;

const morePage = cached(30 * MINUTE, async (key): Promise<HomeSection> => {
  const { lang, id } = parseKey(key);
  const [browseId = "", params] = id.split("~");
  const page = await withClient((yt) => browse(yt, { browseId, ...(params ? { params } : {}) }), lang).catch(() => {
    throw new HttpError(502, msg("discoverMoreFailed"));
  });
  const items: any[] = [];
  let next: string | null = null;
  for (const shelf of shelvesOf(page)) {
    items.push(...itemsOf(shelf));
    next ??= typeof shelf?.continuation === "string" ? shelf.continuation : null;
  }
  for (let round = 0; next && items.length < MAX_MORE && round < MORE_ROUNDS; round++) {
    const token: string = next;
    const more = await withClient((yt) => browse(yt, { continuation: token }), lang).catch(() => null);
    const c = more?.continuation_contents;
    items.push(...(c?.contents ?? c?.items ?? []));
    next = typeof c?.continuation === "string" ? c.continuation : null;
  }
  const title = text(page?.header?.title) || text(page?.header?.header?.title);
  const section = sectionOf(title, items.slice(0, MAX_MORE));
  if (!section) throw new HttpError(404, msg("discoverMoreEmpty"));
  return section;
});

/** A shelf's "See all": everything on its YouTube Music page. */
export const moreSection = (link: MoreLink, lang: Lang) => morePage(keyOf(lang, `${link.browseId}~${link.params ?? ""}`));

export interface HomeFeed {
  sections: HomeSection[];
}

/** "Top artists" (charts): a plain list row, unlike the typed cards of song and playlist shelves. */
function chartArtist(item: any): ArtistCard | null {
  const id = item?.endpoint?.payload?.browseId;
  const name = text(item?.flex_columns?.[0]?.title);
  if (!ARTIST_ID.test(id ?? "") || !name) return null;
  return { id, name, info: text(item?.flex_columns?.[1]?.title), ...imagesOf(item) };
}

/** YouTube Music's own code for the "Global" scope of its charts (its country menu sends this literal). */
const WORLD_CHART = "ZZ";

/** "IT" -> "Italia" in the request's language; "ZZ" -> a translated "World". */
function regionName(code: string, lang: Lang): string {
  if (code === WORLD_CHART) return tr(lang, msg("worldRegion"));
  try {
    return new Intl.DisplayNames(youtubeLang(lang), { type: "region" }).of(code) ?? code;
  } catch {
    return code;
  }
}

/**
 * The charts page for one country (or "ZZ"). Guest sessions get "Top artists" and "Video charts"; the per-song
 * chart comes back empty without a signed-in session.
 */
async function chartShelves(code: string, lang: Lang): Promise<{ artists: any; videos: any }> {
  const page = await withClient((yt) => browse(yt, { browseId: "FEmusic_charts", formData: { selectedValues: [code] } }), lang).catch(
    () => null,
  );
  const shelves = page ? shelvesOf(page) : [];
  return {
    artists: shelves.find((sh) => itemsOf(sh).some((i: any) => i.item_type === "artist")),
    videos: shelves.find((sh) => itemsOf(sh).some((i: any) => i.item_type === "playlist")),
  };
}

const MAX_HOME_TRACKS = 25;
const MAX_NEW_RELEASES = 30;
/** How many moods get their own Home shelf (all of them are in Search). */
const MOOD_HOME_SHELVES = 3;
const MAX_MOOD_TRACKS = 40;

/** The first few moods' tracks, each its own shelf, in YouTube Music's order (names come in the app language). */
async function moodSections(lang: Lang): Promise<HomeSection[]> {
  const picked = (await moods(lang).catch(() => [] as Genre[])).slice(0, MOOD_HOME_SHELVES);
  const pages = await Promise.all(picked.map((m) => genre(m.id, lang).catch(() => null)));
  const sections: HomeSection[] = [];
  for (const [i, page] of pages.entries()) {
    if (page?.tracks.length)
      sections.push({ title: picked[i]!.name, kind: "tracks", items: page.tracks.slice(0, MAX_MOOD_TRACKS), genreId: picked[i]!.id });
  }
  return sections;
}

/**
 * The catalog's own picks, the same for everyone (no sign-in to YouTube, nothing personal): the guest home feed
 * (quick picks, curated playlists), new albums, a few moods, and the charts (top artists, video charts) for the
 * server's region (MUSIKAVA_LOCATION) and the world. Each source fails on its own: only its shelf goes missing.
 */
/** Artists of a chart, at most this many, as their first songs (SONGS_EACH each). */
const CHART_ARTISTS = 12;
const SONGS_EACH = 3;

/**
 * An artist's top songs from the artist page's own shelf alone: the Home's charts need no more. The full page (artist)
 * also reads the whole ranking, every album, live videos, related artists and MusicBrainz, a dozen requests each.
 */
const topSongs = cached(30 * MINUTE, async (key): Promise<Track[]> => {
  const { lang, id } = parseKey(key);
  const page = await withClient((yt) => yt.music.getArtist(id), lang);
  return shelfSongs(itemsOf(page.sections.find((s) => s.type === "MusicShelf")));
});

/** The most played songs of these artists, in their order: every artist's first song, then their second... */
async function songsOfArtists(cards: ArtistCard[], lang: Lang): Promise<Track[]> {
  const lists: Track[][] = [];
  const top = cards.slice(0, CHART_ARTISTS);
  // A few pages at a time: YouTube doesn't like a burst.
  for (let i = 0; i < top.length; i += 4) {
    const got = await Promise.allSettled(top.slice(i, i + 4).map((c) => topSongs(keyOf(lang, c.id))));
    lists.push(...got.map((r) => (r.status === "fulfilled" ? r.value.slice(0, SONGS_EACH) : [])));
  }
  return uniqueTracks(roundRobin(lists));
}

const homeFeed = cached(15 * MINUTE, async (lang): Promise<HomeFeed> => {
  const l = lang as Lang;
  const sections: HomeSection[] = [];
  const [homePage, releasesPage, ownCharts, worldCharts, moodShelves] = await Promise.all([
    withClient((yt) => browse(yt, { browseId: "FEmusic_home" }), l).catch(() => null),
    withClient((yt) => browse(yt, { browseId: "FEmusic_new_releases_albums" }), l).catch(() => null),
    chartShelves(config.location, l),
    chartShelves(WORLD_CHART, l),
    moodSections(l).catch(() => [] as HomeSection[]),
  ]);

  for (const shelf of homePage ? shelvesOf(homePage) : []) {
    const title = text(shelf?.header?.title ?? shelf?.title);
    const items = itemsOf(shelf);
    if (!title || !items.length) continue;
    const more = moreOf(shelf);
    if (items[0]?.item_type === "song") {
      const tracks = uniqueTracks(items.map((i: any) => toTrack(i, "song"))).slice(0, MAX_HOME_TRACKS);
      if (tracks.length) sections.push({ title, kind: "tracks", items: tracks, ...(more ? { more } : {}) });
    } else if (items[0]?.item_type === "playlist") {
      const cards = items.map(playlistCard).filter((c: PlaylistCard | null): c is PlaylistCard => !!c);
      if (cards.length) sections.push({ title, kind: "playlists", items: cards, ...(more ? { more } : {}) });
    } else if (items[0]?.item_type === "album") {
      const cards = items.map(albumCard).filter((c: AlbumCard | null): c is AlbumCard => !!c);
      if (cards.length) sections.push({ title, kind: "albums", items: cards, ...(more ? { more } : {}) });
    }
  }

  if (releasesPage) {
    const cards = itemsOf(shelvesOf(releasesPage)[0])
      .map(albumCard)
      .filter((c: AlbumCard | null): c is AlbumCard => !!c)
      .slice(0, MAX_NEW_RELEASES);
    // Its own page holds them all: "See all" reads it again, past the first ones.
    if (cards.length)
      sections.push({
        title: tr(l, msg("newReleasesTitle")),
        kind: "albums",
        items: cards,
        more: { browseId: "FEmusic_new_releases_albums" },
      });
  }

  sections.push(...moodShelves);

  // The charts' artists as their songs (this country's, the world's), both at once.
  const chartArtists = (charts: typeof ownCharts) =>
    charts.artists ? itemsOf(charts.artists).map(chartArtist).filter((c: ArtistCard | null): c is ArtistCard => !!c) : [];
  const [ownSongs, worldSongs] = await Promise.all([songsOfArtists(chartArtists(ownCharts), l), songsOfArtists(chartArtists(worldCharts), l)]);

  // YouTube's own titles ("Top artists", "Video charts") say what the chart is, not where: the region is added.
  for (const [code, charts, songs] of [
    [config.location, ownCharts, ownSongs],
    [WORLD_CHART, worldCharts, worldSongs],
  ] as const) {
    const region = regionName(code, l);
    // Short, and written over the cover: "Top artisti Italia", "Top artisti Mondo".
    const title = tr(l, msg("chartArtistsTitle", { region }));
    if (songs.length) sections.push({ title, cover: title, kind: "tracks", items: songs });
    if (charts.videos) {
      const base = text(charts.videos.header?.title ?? charts.videos.title);
      const cards = itemsOf(charts.videos).map(playlistCard).filter((c: PlaylistCard | null): c is PlaylistCard => !!c);
      const more = moreOf(charts.videos);
      if (base && cards.length) sections.push({ title: `${base} · ${region}`, kind: "playlists", items: cards, ...(more ? { more } : {}) });
    }
  }
  return { sections };
});

export const home = (lang: Lang) => homeFeed(lang);

// ---- Weekly Mix -------------------------------------------------------------------------------------------------

/** What a Weekly Mix is made from: one person's library and their recent plays (most played first). */
export interface MixSource {
  favorites: Track[];
  history: Track[];
  /** Played in the last weeks, most played first. */
  top: Track[];
}

const MIX_SEEDS = 6;
const MAX_MIX = 40;

/** A shuffle that comes out the same for the same seed: the same mix for the same person and week, anywhere. */
function sample<T>(arr: T[], n: number, seed: string): T[] {
  let h = 2166136261;
  for (let i = 0; i < seed.length; i++) h = Math.imul(h ^ seed.charCodeAt(i), 16777619);
  const random = () => {
    h = (h + 0x6d2b79f5) | 0;
    let x = Math.imul(h ^ (h >>> 15), 1 | h);
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
  const copy = [...arr];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [copy[i], copy[j]] = [copy[j]!, copy[i]!];
  }
  return copy.slice(0, n);
}

/** Monday of this week (UTC), as a key: the mix is the same all week, a new one on Monday. */
export function weekOf(now = Date.now()): string {
  const d = new Date(now);
  d.setUTCHours(0, 0, 0, 0);
  d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
  return d.toISOString().slice(0, 10);
}

const mixes = new Map<string, Promise<Track[] | null>>();

/**
 * Where a person's mix of the week is kept, so it stays the same all week whatever the device, its language or a
 * restart of the server: a file on the server, the app's storage on the phone on its own.
 */
export interface MixShelf {
  get(who: string, week: string): Promise<Track[] | null>;
  set(who: string, week: string, tracks: Track[]): Promise<void>;
}

/**
 * A Weekly Mix for one person (`who`: their account): the radio of a few seeds, interleaved, minus everything they
 * already have or played. Half the seeds are their most played of the last weeks, half drawn from their favorites
 * and history, so the mix follows what they listen to now without always the same few songs. The draw is seeded by
 * the person and the week, and the mix is kept (`shelf`): the same on every device all week, a new one on Monday;
 * only its title follows the language asked. Null with nothing to start from.
 */
export async function weeklyMix(who: string, source: MixSource, lang: Lang, radioOf = radio, shelf?: MixShelf): Promise<HomeSection | null> {
  const week = weekOf();
  const key = `${who}|${week}`;
  let made = mixes.get(key);
  if (!made) {
    made = (async (): Promise<Track[] | null> => {
      const kept = await shelf?.get(who, week).catch(() => null);
      if (kept?.length) return kept;
      const known = new Set([...source.favorites, ...source.history, ...source.top].map((t) => t.id));
      if (!known.size) return null;
      const top = source.top.slice(0, MIX_SEEDS * 2);
      const fromTop = sample(top, Math.min(MIX_SEEDS / 2, top.length), `${key}|top`);
      const taken = new Set(fromTop.map((t) => t.id));
      const pool = [...source.favorites, ...source.history].filter((t) => !taken.has(t.id));
      const seeds = [...fromTop, ...sample(pool, MIX_SEEDS - fromTop.length, `${key}|pool`)];
      const radios = await Promise.all(seeds.map((t) => radioOf(t.id).catch(() => [] as Track[])));
      // A seed's radio is the same list each time: drawn in this week's order, not always its first songs.
      const lists = radios.map((l, i) => sample(l, l.length, `${key}|radio${i}`));
      const tracks = uniqueTracks(roundRobin(lists).filter((t) => !known.has(t.id))).slice(0, MAX_MIX);
      if (!tracks.length) throw new Error("no mix tracks"); // not kept: tried again next time
      await shelf?.set(who, week, tracks).catch(() => {});
      return tracks;
    })();
    const promise = made;
    mixes.set(key, promise);
    promise.catch(() => mixes.get(key) === promise && mixes.delete(key));
    // Last week's mixes go.
    for (const k of mixes.keys()) if (!k.endsWith(`|${week}`)) mixes.delete(k);
  }
  const tracks = await made;
  return tracks ? { title: tr(lang, msg("weeklyMixTitle")), kind: "tracks", items: tracks } : null;
}
