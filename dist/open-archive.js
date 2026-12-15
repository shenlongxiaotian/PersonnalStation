// 开放影视库 — Internet Archive 公共领域影片源
// 只使用运行时预置的 req()/http()，桌面 Node 与手机 QuickJS 都能跑。
// 内容全部来自 archive.org 的公共领域（public domain）馆藏，可合法播放。

const HOST = 'https://archive.org';
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36';

const CLASSES = [
    { type_id: 'feature_films', type_name: '公共领域长片' },
    { type_id: 'silent_films', type_name: '默片时代' },
    { type_id: 'classic_cartoons', type_name: '经典动画' },
    { type_id: 'animationandcartoons', type_name: '动画短片' },
    { type_id: 'short_films', type_name: '短片' },
    { type_id: 'moviesandfilms', type_name: '全部影片' },
];

const PAGE_SIZE = 24;

function get(url) {
    const r = req(url, { headers: { 'User-Agent': UA }, timeout: 30000 });
    if (!r || !r.content) throw new Error('empty response: ' + url);
    return r.content;
}

function getJson(url) {
    return JSON.parse(get(url));
}

function pic(id) {
    return HOST + '/services/img/' + id;
}

function toItem(doc) {
    const id = doc.identifier;
    let name = doc.title || id;
    if (Array.isArray(name)) name = name[0];
    const year = doc.year ? String(doc.year) : '';
    return {
        vod_id: id,
        vod_name: name,
        vod_pic: pic(id),
        vod_remarks: year,
    };
}

function searchUrl(query, page) {
    const fl = 'fl%5B%5D=identifier&fl%5B%5D=title&fl%5B%5D=year&fl%5B%5D=description';
    return HOST + '/advancedsearch.php?q=' + encodeURIComponent(query) +
        '&' + fl + '&rows=' + PAGE_SIZE + '&page=' + page +
        '&sort%5B%5D=downloads%20desc&output=json';
}

function pickMp4(files) {
    const out = [];
    for (const f of files || []) {
        const n = f.name || '';
        if (!/\.(mp4|m4v|webm|ogv)$/i.test(n)) continue;
        if (/\.(thumbs|spectrogram)/i.test(n)) continue;
        out.push(f);
    }
    out.sort((a, b) => Number(b.size || 0) - Number(a.size || 0));
    return out;
}

async function init(ext) { }

async function home(filter) {
    return JSON.stringify({ class: CLASSES, filters: {} });
}

async function homeVod() {
    const data = getJson(searchUrl('collection:feature_films AND mediatype:movies', 1));
    const list = (data.response.docs || []).map(toItem);
    return JSON.stringify({ list });
}

async function category(tid, pg, filter, extend) {
    const page = Math.max(1, Number(pg) || 1);
    const query = 'collection:' + tid + ' AND mediatype:movies';
    const data = getJson(searchUrl(query, page));
    const docs = data.response.docs || [];
    const total = Number(data.response.numFound || 0);
    const list = docs.map(toItem);
    const pagecount = Math.max(1, Math.ceil(total / PAGE_SIZE));
    return JSON.stringify({ page, pagecount, limit: list.length, total, list });
}

async function detail(id) {
    const meta = getJson(HOST + '/metadata/' + encodeURIComponent(id));
    const m = meta.metadata || {};
    const files = pickMp4(meta.files);
    const episodes = files.map((f, i) => '第' + (i + 1) + '集$' + HOST + '/download/' + id + '/' + encodeURIComponent(f.name));
    let name = m.title || id;
    if (Array.isArray(name)) name = name[0];
    let content = m.description || '';
    if (Array.isArray(content)) content = content.join(' ');
    content = String(content).replace(/<[^>]+>/g, '').slice(0, 500);
    return JSON.stringify({
        list: [{
            vod_id: id,
            vod_name: name,
            vod_pic: pic(id),
            vod_year: m.year ? String(m.year) : '',
            vod_content: content,
            vod_play_from: 'Archive',
            vod_play_url: episodes.join('#'),
        }],
    });
}

async function search(wd, quick, pg) {
    const page = Math.max(1, Number(pg) || 1);
    const query = 'title:(' + wd + ') AND mediatype:movies';
    const data = getJson(searchUrl(query, page));
    const list = (data.response.docs || []).map(toItem);
    return JSON.stringify({ list });
}

async function play(flag, id, flags) {
    return JSON.stringify({ parse: 0, url: id, header: { 'User-Agent': UA } });
}

export default { init, home, homeVod, category, detail, search, play };
