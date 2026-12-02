// Bloqueio de IP, registro de tentativas e sessões.
// As regras de bloqueio moram no MySQL (database/07_acesso.sql); aqui só chamamos.
import { gerarToken, hashToken } from "./seguranca.js";

export const COOKIE_SESSAO = "mz_sessao";

export function ipDaRequisicao(req) {
  let ip = req.ip || req.socket?.remoteAddress || "0.0.0.0";
  if (ip.startsWith("::ffff:")) ip = ip.slice(7);
  return ip.slice(0, 45);
}

export function lerCookie(req, nome) {
  const cabecalho = req.headers.cookie;
  if (!cabecalho) return null;
  for (const parte of cabecalho.split(";")) {
    const i = parte.indexOf("=");
    if (i === -1) continue;
    if (parte.slice(0, i).trim() === nome) {
      try { return decodeURIComponent(parte.slice(i + 1).trim()); } catch { return null; }
    }
  }
  return null;
}

export function criarAcesso({ banco, config }) {
  const opcoesCookie = {
    httpOnly: true,
    secure: config.producao,
    sameSite: "lax",
    path: "/"
  };

  return {
    async verificar(ip, email) {
      const r = await banco.procedure("sp_verificar_acesso", [ip, email || null]);
      return {
        permanente: Number(r?.permanente) === 1,
        bloqueadoAte: r?.bloqueado_ate || null,
        segundos: r?.segundos_restantes != null ? Number(r.segundos_restantes) : null,
        emailTravado: Number(r?.email_travado) === 1
      };
    },

    async registrar(ip, email, sucesso, motivo) {
      const r = await banco.procedure("sp_registrar_tentativa", [ip, email || null, sucesso ? 1 : 0, motivo]);
      return {
        resultado: r?.resultado || "ok",
        segundos: r?.segundos_restantes != null ? Number(r.segundos_restantes) : null,
        restantes: r?.falhas_restantes != null ? Number(r.falhas_restantes) : null
      };
    },

    // Quantas tentativas de um tipo este IP (ou e-mail) fez nos últimos N minutos.
    async contarRecentes({ ip, email, motivo, minutos }) {
      const campo = email ? "email" : "ip";
      const valor = email || ip;
      const linha = await banco.primeira(
        `SELECT COUNT(*) AS total FROM tentativas_login
          WHERE ${campo} = ? AND motivo = ? AND criado_em > NOW() - INTERVAL ? MINUTE`,
        [valor, motivo, Number(minutos)]
      );
      return Number(linha?.total || 0);
    },

    async criarSessao(res, usuarioId, ip, userAgent) {
      const token = gerarToken();
      await banco.consulta(
        `INSERT INTO sessoes (usuario_id, token_hash, ip, user_agent, expira_em)
         VALUES (?, ?, ?, ?, NOW() + INTERVAL ? DAY)`,
        [usuarioId, hashToken(token), ip, (userAgent || "").slice(0, 255), config.sessaoDias]
      );
      await banco.consulta("UPDATE usuarios SET ultimo_login_em = NOW() WHERE id = ?", [usuarioId]);
      res.cookie(COOKIE_SESSAO, token, { ...opcoesCookie, maxAge: config.sessaoDias * 24 * 60 * 60 * 1000 });
    },

    // Lê a sessão do cookie. Devolve { usuario } (ou usuario null) e
    // `expirada: true` quando a sessão ficou parada mais que o limite de
    // inatividade (RNF05) — nesse caso ela é apagada na hora.
    // O "último uso" é renovado no máximo 1 vez por minuto (poupa o banco).
    async carregarSessao(req) {
      const token = lerCookie(req, COOKIE_SESSAO);
      if (!token || token.length > 100) return { usuario: null, expirada: false };
      const linha = await banco.primeira(
        `SELECT u.id, u.nome, u.email, u.papel, u.status, s.id AS sessao_id,
                TIMESTAMPDIFF(SECOND, s.ultimo_uso_em, NOW()) AS parado_segundos
           FROM sessoes s
           JOIN usuarios u ON u.id = s.usuario_id
          WHERE s.token_hash = ?
            AND s.encerrada_em IS NULL
            AND s.expira_em > NOW()
            AND u.status = 'ativo'`,
        [hashToken(token)]
      );
      if (!linha) return { usuario: null, expirada: false };
      const parado = Number(linha.parado_segundos);
      if (parado > config.sessaoInatividadeMinutos * 60) {
        await banco.consulta("DELETE FROM sessoes WHERE id = ?", [linha.sessao_id]);
        return { usuario: null, expirada: true };
      }
      if (parado >= 60) {
        await banco.consulta(
          "UPDATE sessoes SET ultimo_uso_em = NOW() WHERE id = ? AND ultimo_uso_em < NOW() - INTERVAL 1 MINUTE",
          [linha.sessao_id]
        );
      }
      const { parado_segundos, ...usuario } = linha; // eslint-disable-line no-unused-vars
      return { usuario, expirada: false };
    },

    // Cria um link de uso único para a pessoa criar/trocar a senha e invalida
    // os links anteriores dela. `exec` é o banco ou uma transação.
    // Devolve o endereço completo (APP_URL/?redefinir=TOKEN).
    async criarLinkDeSenha(exec, usuarioId, ip, minutos) {
      const token = gerarToken();
      await exec.consulta("UPDATE redefinicoes_senha SET usado_em = NOW() WHERE usuario_id = ? AND usado_em IS NULL", [usuarioId]);
      await exec.consulta(
        "INSERT INTO redefinicoes_senha (usuario_id, token_hash, ip, expira_em) VALUES (?, ?, ?, NOW() + INTERVAL ? MINUTE)",
        [usuarioId, hashToken(token), ip, Number(minutos)]
      );
      return `${config.appUrl}/?redefinir=${encodeURIComponent(token)}`;
    },

    limparCookie(res) {
      res.clearCookie(COOKIE_SESSAO, opcoesCookie);
    },

    async encerrarSessao(req, res) {
      const token = lerCookie(req, COOKIE_SESSAO);
      if (token) {
        await banco.consulta("UPDATE sessoes SET encerrada_em = NOW() WHERE token_hash = ? AND encerrada_em IS NULL", [hashToken(token)]);
      }
      res.clearCookie(COOKIE_SESSAO, opcoesCookie);
    },

    async encerrarTodasAsSessoes(usuarioId, { excetoSessaoId = null } = {}) {
      await banco.consulta(
        "UPDATE sessoes SET encerrada_em = NOW() WHERE usuario_id = ? AND encerrada_em IS NULL AND id <> ?",
        [usuarioId, excetoSessaoId == null ? 0 : excetoSessaoId]
      );
    }
  };
}
