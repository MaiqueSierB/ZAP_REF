// Avisos automáticos do bolão no grupo do Regresso (lê o banco do bolão; estado guardado no banco do Zap):
//   • lembrete ~1h antes dos jogos, marcando só quem já palpitou nesta temporada, vinculou o Zap e ainda não palpitou nesses jogos
//   • campeão e pódio quando a temporada termina
//   • aviso de temporada nova (ranking zerado)
import config from './config.js';
import { banco, getEstado, setEstado, zapIdsDe } from './bancos.js';

const P = config.prefixo;
const ENCERRADO = "('FINISHED','CANCELLED','AWARDED')";
const hora = iso => new Date(iso).toLocaleTimeString('pt-BR', { timeZone: 'America/Sao_Paulo', hour: '2-digit', minute: '2-digit' });

function jidDe(discordId) {
    const ids = zapIdsDe(discordId);
    return ids.find(i => i.endsWith('@s.whatsapp.net')) || ids[0] || null;
}
const nomeDe = discordId => banco('zap').prepare('SELECT nome FROM vinculos WHERE discord_id = ? AND nome IS NOT NULL').get(discordId)?.nome;
const temporadaAtual = d => d.prepare('SELECT MAX(temporada) AS t FROM jogos').get()?.t ?? null;

// ---------- Lembrete 1h antes ----------
export function lembreteUmaHora(agora = Date.now()) {
    const d = banco('bolao');
    if (!d) return null;
    const jogos = d.prepare(`SELECT * FROM jogos WHERE status IN ('SCHEDULED','TIMED') AND data_utc > ? AND data_utc <= ? ORDER BY data_utc`)
        .all(new Date(agora).toISOString(), new Date(agora + 60 * 60_000).toISOString())
        .filter(j => !getEstado(`bolao_lembrete_${j.id}`));
    if (!jogos.length) return null;
    for (const j of jogos) setEstado(`bolao_lembrete_${j.id}`, new Date(agora).toISOString());
    // Só quem já palpitou nesta temporada (e vinculou o Zap): quem não joga o bolão não é marcado
    const participantes = d.prepare(`SELECT DISTINCT p.user_id FROM palpites p JOIN jogos j ON j.id = p.jogo_id WHERE j.temporada = ?`)
        .all(temporadaAtual(d)).map(r => r.user_id);
    const palpitou = d.prepare('SELECT 1 FROM palpites WHERE jogo_id = ? AND user_id = ?');
    const faltam = participantes.filter(uid => jogos.some(j => !palpitou.get(j.id, uid))).map(jidDe).filter(Boolean);
    if (!faltam.length) return null;   // todo mundo palpitou: não precisa encher o grupo
    return {
        text: `⏰ *Menos de 1h pro jogo!*\n${jogos.map(j => `• ${j.casa} x ${j.fora} — ${hora(j.data_utc)}`).join('\n')}\n\n` +
            `Ainda não palpitaram: ${faltam.map(j => `@${j.split('@')[0]}`).join(' ')}\nUse *${P}bolao* e *${P}palpite <nº> <placar>*`,
        mentions: faltam
    };
}

// ---------- Fim de temporada e temporada nova ----------
export function campeaoTemporada() {
    const d = banco('bolao');
    if (!d) return null;
    const temporadas = d.prepare(`SELECT temporada AS t, SUM(CASE WHEN status NOT IN ${ENCERRADO} THEN 1 ELSE 0 END) AS abertos, COUNT(*) AS total
        FROM jogos WHERE temporada IS NOT NULL GROUP BY temporada ORDER BY temporada`).all();
    for (const r of temporadas) {
        if (r.abertos > 0 || r.total < 10 || getEstado(`bolao_campeao_${r.t}`)) continue;
        setEstado(`bolao_campeao_${r.t}`, new Date().toISOString());
        const top = d.prepare(`SELECT p.user_id, MAX(p.username) AS username, COALESCE(SUM(p.pontos), 0) AS pontos,
                SUM(CASE WHEN p.pontos = 25 THEN 1 ELSE 0 END) AS exatos
            FROM palpites p JOIN jogos j ON j.id = p.jogo_id WHERE j.temporada = ?
            GROUP BY p.user_id ORDER BY pontos DESC, exatos DESC, COUNT(p.pontos) DESC LIMIT 10`).all(r.t);
        if (!top.length) continue;
        const mencoes = top.slice(0, 3).map(x => jidDe(x.user_id)).filter(Boolean);
        const nome = x => { const j = jidDe(x.user_id); return j && mencoes.includes(j) ? `@${j.split('@')[0]}` : (nomeDe(x.user_id) ?? x.username ?? 'alguém'); };
        return {
            text: `🏆 *Bolão ${r.t} encerrado!*\n` +
                top.map((x, i) => `${['🥇', '🥈', '🥉'][i] ?? `${i + 1}.`} ${nome(x)} — ${x.pontos} pts (${x.exatos} exato${x.exatos === 1 ? "" : "s"})`).join('\n') +
                `\n\nParabéns, ${nome(top[0])}! 🎉`,
            mentions: mencoes
        };
    }
    return null;
}

export function temporadaNova() {
    const d = banco('bolao');
    if (!d) return null;
    const t = temporadaAtual(d);
    if (t == null || getEstado(`bolao_abertura_${t}`)) return null;
    setEstado(`bolao_abertura_${t}`, new Date().toISOString());
    const anterior = d.prepare('SELECT 1 FROM palpites p JOIN jogos j ON j.id = p.jogo_id WHERE j.temporada < ? LIMIT 1').get(t);
    if (!anterior) return null;
    return { text: `🆕 *Bolão ${t} aberto!* O ranking começou do zero.\nVeja os jogos com *${P}bolao* e mande seu palpite com *${P}palpite <nº> <placar>*. Boa sorte! ⚽` };
}

// Chamado de 5 em 5 minutos
export async function verificarBolao(sock) {
    if (!config.grupoId) return;
    for (const msg of [lembreteUmaHora(), campeaoTemporada(), temporadaNova()]) {
        if (msg) await sock.sendMessage(config.grupoId, msg);
    }
}
