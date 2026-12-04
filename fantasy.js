// Fantasy de estreias (o mesmo do /fantasy do RMDB, nas mesmas tabelas do banco do RMDB).
// Regras: no dia 20 sai a lista das estreias do mês seguinte; cada um escala até 5 filmes até o dia 1,
// 1 capitão vale 2x; no dia 15 do mês seguinte a nota do TMDB (com pelo menos 20 votos) decide.
//   !fantasy                     → lista do próximo mês + seu time
//   !escalar <nº ou nome> [...]  → põe filme(s) no time (ex.: !escalar 1 4 7)
//   !capitao <nº ou nome>        → escolhe o capitão
//   !fantasy tirar <nº ou nome>  → tira do time
//   !fantasy time                → seu time · !fantasy ranking → ranking do mês em jogo
import config from './config.js';
import { banco, getEstado, setEstado } from './bancos.js';

const MAX_FILMES = 5;
const MIN_VOTOS = 20;
const P = config.prefixo;

async function tmdb(caminho) {
    if (!config.tmdbKey) throw new Error('chave do TMDB não encontrada');
    const sep = caminho.includes('?') ? '&' : '?';
    const r = await fetch(`https://api.themoviedb.org/3${caminho}${sep}api_key=${config.tmdbKey}&language=pt-BR`, { signal: AbortSignal.timeout(15_000) });
    if (!r.ok) throw new Error(`TMDB respondeu ${r.status}`);
    return r.json();
}
const pausa = ms => new Promise(r => setTimeout(r, ms));

function rmdb() {
    const d = banco('rmdb');
    if (!d) throw new Error('banco do RMDB não encontrado');
    d.exec(`
      CREATE TABLE IF NOT EXISTS fantasy_pool (temporada TEXT NOT NULL, tmdb_id INTEGER NOT NULL, titulo TEXT NOT NULL, estreia TEXT, PRIMARY KEY (temporada, tmdb_id));
      CREATE TABLE IF NOT EXISTS fantasy_picks (temporada TEXT NOT NULL, discord_id TEXT NOT NULL, tmdb_id INTEGER NOT NULL, capitao INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (temporada, discord_id, tmdb_id));
      CREATE TABLE IF NOT EXISTS fantasy_final (temporada TEXT PRIMARY KEY, resultado TEXT NOT NULL, apurado_em INTEGER NOT NULL);`);
    return d;
}

// ---------- Datas (horário de Brasília) ----------
export const hojeISO = (agora = new Date()) => agora.toLocaleDateString('sv-SE', { timeZone: 'America/Sao_Paulo' });
export function temporada(offset = 0, agora = new Date()) {
    const [a, m] = hojeISO(agora).split('-').map(Number);
    const d = new Date(Date.UTC(a, m - 1 + offset, 1));
    return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}
const inicio = t => new Date(`${t}-01T00:00:00-03:00`);
const ultimoDia = t => { const [a, m] = t.split('-').map(Number); return `${t}-${String(new Date(Date.UTC(a, m, 0)).getUTCDate()).padStart(2, '0')}`; };
export const aberta = (t, agora = new Date()) => agora.getTime() < inicio(t).getTime();
const MESES = ['janeiro', 'fevereiro', 'março', 'abril', 'maio', 'junho', 'julho', 'agosto', 'setembro', 'outubro', 'novembro', 'dezembro'];
export const nomeTemporada = t => `${MESES[Number(t.slice(5, 7)) - 1]}/${t.slice(0, 4)}`;
const dm = iso => iso ? `${iso.slice(8, 10)}/${iso.slice(5, 7)}` : '?';

// ---------- Lista, time e escolhas ----------
export const pool = t => rmdb().prepare('SELECT tmdb_id, titulo, estreia FROM fantasy_pool WHERE temporada = ? ORDER BY estreia, titulo').all(t);
export const time = (discordId, t) => rmdb().prepare(`
    SELECT p.tmdb_id, p.capitao, f.titulo FROM fantasy_picks p
    JOIN fantasy_pool f ON f.temporada = p.temporada AND f.tmdb_id = p.tmdb_id
    WHERE p.temporada = ? AND p.discord_id = ? ORDER BY p.capitao DESC, f.titulo`).all(t, discordId);

// Mesma regra do RMDB: só estreias de verdade (lançadas no mundo há no máximo 90 dias), até 20 filmes.
// Normalmente quem gera é o RMDB no dia 20; o Zap gera se ainda não existir.
export async function gerarPool(t) {
    const corte = new Date(inicio(t).getTime() - 90 * 86400e3).toISOString().slice(0, 10);
    const novos = [];
    for (let page = 1; page <= 3 && novos.length < 20; page++) {
        const d = await tmdb(`/discover/movie?region=BR&with_release_type=2|3&sort_by=popularity.desc&release_date.gte=${t}-01&release_date.lte=${ultimoDia(t)}&page=${page}`);
        for (const f of d.results ?? []) {
            if (novos.length >= 20) break;
            if (!f.release_date || f.release_date < corte) continue;
            const det = await tmdb(`/movie/${f.id}`);
            if (det.release_date && det.release_date < corte) continue;
            novos.push(f);
            await pausa(100);
        }
        if (page >= (d.total_pages ?? 1)) break;
    }
    const ins = rmdb().prepare('INSERT OR IGNORE INTO fantasy_pool VALUES (?, ?, ?, ?)');
    for (const f of novos) ins.run(t, f.id, f.title, f.release_date);
    return pool(t);
}

const listaNumerada = lista => lista.map((f, i) => `${i + 1}. ${f.titulo} (${dm(f.estreia)})`).join('\n');
const linhaTime = meus => meus.length
    ? meus.map(m => `${m.capitao ? '⭐' : '•'} ${m.titulo}${m.capitao ? ' (capitão, 2x)' : ''}`).join('\n')
    : 'nenhum filme ainda';

function acharNaLista(lista, escolha) {
    if (/^\d+$/.test(escolha)) return lista[Number(escolha) - 1];
    const e = escolha.toLowerCase();
    return lista.find(x => x.titulo.toLowerCase() === e) ?? lista.find(x => x.titulo.toLowerCase().includes(e));
}

function escalarUm(discordId, t, lista, escolha, capitao) {
    const f = acharNaLista(lista, escolha);
    if (!f) return `❌ "${escolha}" não está na lista (veja *${P}fantasy*)`;
    const d = rmdb();
    const meus = time(discordId, t);
    const jaTem = meus.find(m => m.tmdb_id === f.tmdb_id);
    if (!jaTem && meus.length >= MAX_FILMES) return `❌ ${f.titulo}: seu time já tem ${MAX_FILMES} filmes (tire um com *${P}fantasy tirar <nº>*)`;
    if (jaTem && !capitao) return `• ${f.titulo} já estava no time`;
    d.transaction(() => {
        if (capitao) d.prepare('UPDATE fantasy_picks SET capitao = 0 WHERE temporada = ? AND discord_id = ?').run(t, discordId);
        d.prepare(`INSERT INTO fantasy_picks VALUES (?, ?, ?, ?)
            ON CONFLICT(temporada, discord_id, tmdb_id) DO UPDATE SET capitao = excluded.capitao`).run(t, discordId, f.tmdb_id, capitao ? 1 : 0);
    })();
    return capitao ? `⭐ ${f.titulo} é seu capitão (vale 2x)` : `✅ ${f.titulo}`;
}

function checarAberto(t) {
    if (!aberta(t)) return `🔒 As escolhas do fantasy de ${nomeTemporada(t)} já fecharam.`;
    if (!pool(t).length) return `🗓️ A lista de estreias de ${nomeTemporada(t)} sai no dia 20. Aí é só usar *${P}fantasy*.`;
    return null;
}

export function escalar(discordId, escolhas, capitao = false) {
    const t = temporada(1);
    const bloqueio = checarAberto(t);
    if (bloqueio) return bloqueio;
    if (!escolhas.length) return capitao ? `Use: *${P}capitao <número ou nome>*` : `Use: *${P}escalar <número ou nome>* (dá pra mandar vários: ${P}escalar 1 4 7)`;
    const lista = pool(t);
    // Com nome, o texto inteiro é um filme; com números, cada número é um filme
    const itens = escolhas.every(e => /^\d+$/.test(e)) ? escolhas : [escolhas.join(' ')];
    const linhas = (capitao ? itens.slice(0, 1) : itens).map(e => escalarUm(discordId, t, lista, e, capitao));
    const meus = time(discordId, t);
    return `${linhas.join('\n')}\n\n🎬 *Seu time (${meus.length}/${MAX_FILMES})*\n${linhaTime(meus)}` +
        (meus.length && !meus.some(m => m.capitao) ? `\n\nFalta o capitão: *${P}capitao <nº>*` : '');
}

export function tirar(discordId, escolha) {
    const t = temporada(1);
    if (!aberta(t)) return '🔒 As escolhas já fecharam.';
    if (!escolha) return `Use: *${P}fantasy tirar <número ou nome>*`;
    const f = acharNaLista(pool(t), escolha);
    const meu = f && time(discordId, t).find(m => m.tmdb_id === f.tmdb_id);
    if (!meu) return 'Esse filme não está no seu time.';
    rmdb().prepare('DELETE FROM fantasy_picks WHERE temporada = ? AND discord_id = ? AND tmdb_id = ?').run(t, discordId, f.tmdb_id);
    return `🗑️ ${f.titulo} saiu do seu time (${time(discordId, t).length}/${MAX_FILMES}).`;
}

export async function resumo(discordId) {
    const t = temporada(1);
    let lista = pool(t);
    if (!lista.length && Number(hojeISO().slice(8, 10)) >= 20) lista = await gerarPool(t).catch(() => []);
    const emJogo = temporada();
    if (!lista.length) {
        return `🎟️ *Fantasy de estreias*\nA lista de ${nomeTemporada(t)} sai no dia 20.\n` +
            `O de ${nomeTemporada(emJogo)} está rolando: *${P}fantasy ranking*\n\n${regras()}`;
    }
    const meus = discordId ? time(discordId, t) : [];
    return `🎟️ *Fantasy de ${nomeTemporada(t)}* — ${aberta(t) ? 'escolhas abertas até o fim do mês' : 'escolhas fechadas 🔒'}\n` +
        `${listaNumerada(lista)}\n\n` +
        (discordId ? `🎬 *Seu time (${meus.length}/${MAX_FILMES})*\n${linhaTime(meus)}\n\n` : '') +
        regras();
}

const regras = () => `Escale até ${MAX_FILMES} filmes com *${P}escalar <nº>* (ex.: ${P}escalar 1 4 7) e escolha 1 capitão (vale 2x) com *${P}capitao <nº>*. ` +
    `Pontos = nota do filme no TMDB; resultado no dia 15 do mês seguinte. Vale o mesmo time no Discord (/fantasy).`;

// ---------- Ranking ----------
const cacheNotas = new Map();   // tmdb_id -> { nota, em }
async function notaTmdb(id) {
    const c = cacheNotas.get(id);
    if (c && Date.now() - c.em < 30 * 60_000) return c.nota;
    let nota = 0;
    try {
        const d = await tmdb(`/movie/${id}`);
        nota = d.vote_count >= MIN_VOTOS ? d.vote_average : 0;
    } catch { nota = 0; }
    cacheNotas.set(id, { nota, em: Date.now() });
    return nota;
}

export async function calcularRanking(t) {
    const d = rmdb();
    const fechado = d.prepare('SELECT resultado FROM fantasy_final WHERE temporada = ?').get(t);
    if (fechado) return { final: true, tabela: JSON.parse(fechado.resultado) };
    const picks = d.prepare('SELECT * FROM fantasy_picks WHERE temporada = ?').all(t);
    const notas = {};
    for (const id of [...new Set(picks.map(p => p.tmdb_id))]) { notas[id] = await notaTmdb(id); await pausa(150); }
    const pontos = {};
    for (const p of picks) pontos[p.discord_id] = (pontos[p.discord_id] ?? 0) + notas[p.tmdb_id] * (p.capitao ? 2 : 1);
    const tabela = Object.entries(pontos).map(([id, pts]) => ({ id, pts: Math.round(pts * 10) / 10 })).sort((a, b) => b.pts - a.pts);
    return { final: false, tabela };
}

function nomes() {
    return new Map(banco('zap').prepare('SELECT discord_id, nome FROM vinculos').all().map(r => [r.discord_id, r.nome]));
}
const formatarTabela = tabela => {
    const n = nomes();
    return tabela.map((r, i) => `${['🥇', '🥈', '🥉'][i] ?? `${i + 1}.`} ${n.get(r.id) ?? 'alguém do Discord'} — ${r.pts} pts`).join('\n');
};

export async function ranking() {
    const t = temporada();
    const { final, tabela } = await calcularRanking(t);
    if (!tabela.length) return `🏆 Ninguém escalou time no fantasy de ${nomeTemporada(t)}. O próximo abre no dia 20: *${P}fantasy*`;
    return `🏆 *Fantasy de ${nomeTemporada(t)}* ${final ? '(resultado final)' : '(parcial — vale a nota de hoje no TMDB; o resultado sai dia 15)'}\n${formatarTabela(tabela)}`;
}

// ---------- Avisos automáticos no grupo do Regresso ----------
// Lista aberta (dia 20+), última chamada (último dia do mês, a partir das 18h) e resultado (dia 15+, mês anterior).
export async function verificarFantasy(sock, agora = new Date()) {
    if (!config.grupoId) return;
    const hoje = hojeISO(agora);
    const dia = Number(hoje.slice(8, 10));
    const hora = Number(agora.toLocaleString('en-US', { timeZone: 'America/Sao_Paulo', hour: 'numeric', hour12: false }));
    if (hora < 10) return;
    const mandar = text => sock.sendMessage(config.grupoId, { text });

    const prox = temporada(1, agora);
    if (dia >= 20 && !getEstado(`fantasy_aberto_${prox}`)) {
        let lista = pool(prox);
        if (!lista.length) lista = await gerarPool(prox);
        if (lista.length) {
            setEstado(`fantasy_aberto_${prox}`, hoje);
            await mandar(`🎟️ *Fantasy de estreias de ${nomeTemporada(prox)} aberto!*\n${listaNumerada(lista)}\n\n${regras()}\nEscolhas até o fim do mês.`);
        }
    }

    if (hoje === ultimoDia(temporada(0, agora)) && hora >= 18 && !getEstado(`fantasy_ultima_${prox}`) && pool(prox).length) {
        setEstado(`fantasy_ultima_${prox}`, hoje);
        const n = rmdb().prepare('SELECT COUNT(DISTINCT discord_id) AS n FROM fantasy_picks WHERE temporada = ?').get(prox).n;
        await mandar(`⏳ *Última chamada do fantasy de ${nomeTemporada(prox)}!* As escolhas fecham à meia-noite.\n` +
            `${n ? `${n} ${n > 1 ? 'pessoas já escalaram' : 'pessoa já escalou'}.` : 'Ninguém escalou ainda.'} Veja a lista com *${P}fantasy*.`);
    }

    const passada = temporada(-1, agora);
    if (dia >= 15 && !getEstado(`fantasy_resultado_${passada}`)) {
        const d = rmdb();
        const temPicks = d.prepare('SELECT 1 FROM fantasy_picks WHERE temporada = ? LIMIT 1').get(passada);
        setEstado(`fantasy_resultado_${passada}`, hoje);
        if (!temPicks) return;
        let { final, tabela } = await calcularRanking(passada);
        // Se o RMDB ainda não apurou, apura aqui com o mesmo formato (o Discord passa a mostrar o mesmo resultado)
        if (!final) d.prepare('INSERT OR IGNORE INTO fantasy_final VALUES (?, ?, ?)').run(passada, JSON.stringify(tabela), Date.now());
        if (tabela.length) {
            await mandar(`🏆 *Resultado do fantasy de ${nomeTemporada(passada)}*\n${formatarTabela(tabela)}\n\n` +
                `Parabéns, *${nomes().get(tabela[0].id) ?? 'campeão'}*! 🍿`);
        }
    }
}
