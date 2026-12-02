// Rotas do administrador: criar contas, aprovar cadastros, mudar papel,
// desativar, mandar link de nova senha, liberar IP e configurações.
// Só administradores chegam aqui (verificado em app.js).
import { Router } from "express";
import { auditar } from "../auditoria.js";
import { EMAIL_RE, SEM_SENHA, normalizarEmail } from "./auth.js";
import { lerConfig, lerDiasAlerta, DIAS_ALERTA_MIN, DIAS_ALERTA_MAX } from "../configuracoes.js";

const PAPEIS = ["administrador", "funcionario"];

const usuarioDaResposta = (u) => ({ id: u.id, nome: u.nome, email: u.email, papel: u.papel, status: u.status });

export function rotasAdmin({ banco, config, acesso, email }) {
  const r = Router();
  const minutosDoLink = config.linkAdministradorHoras * 60;

  function invalido(res, campo, mensagem) {
    return res.status(400).json({ erro: "validacao", campo, mensagem });
  }

  function idDaRota(req) {
    const id = Number(req.params.id);
    return Number.isInteger(id) && id > 0 ? id : null;
  }

  async function outrosAdminsAtivos(excetoId) {
    const linha = await banco.primeira(
      "SELECT COUNT(*) AS total FROM usuarios WHERE papel = 'administrador' AND status = 'ativo' AND id <> ?",
      [excetoId]
    );
    return Number(linha.total);
  }

  // GET /api/admin/usuarios
  r.get("/usuarios", async (req, res) => {
    const usuarios = await banco.consulta(
      `SELECT id, nome, email, papel, status, criado_em, aprovado_em, ultimo_login_em
         FROM usuarios
        ORDER BY FIELD(status, 'pendente', 'ativo', 'desativado', 'recusado'), criado_em DESC`
    );
    res.json({
      usuarios: usuarios.map((u) => ({ ...u, eu: u.id === req.usuario.id }))
    });
  });

  // POST /api/admin/usuarios — { nome, email, papel }
  // Cria a conta já ativa, sem senha utilizável, e manda por e-mail um link
  // (uso único, 24 h) para a pessoa criar a própria senha.
  r.post("/usuarios", async (req, res) => {
    const nome = typeof req.body?.nome === "string" ? req.body.nome.trim().replace(/\s+/g, " ") : "";
    const emailNovo = normalizarEmail(req.body?.email);
    const papel = req.body?.papel;
    if (nome.length < 2 || nome.length > 120) return invalido(res, "nome", "Informe o nome (2 a 120 caracteres).");
    if (!EMAIL_RE.test(emailNovo) || emailNovo.length > 190) return invalido(res, "email", "Informe um e-mail válido.");
    if (!PAPEIS.includes(papel)) return invalido(res, "papel", "Papel deve ser administrador ou funcionário.");

    const EXISTENTE = { erro: "email_existente", mensagem: "Já existe uma conta com esse e-mail." };
    if (await banco.primeira("SELECT id FROM usuarios WHERE email = ?", [emailNovo])) return res.status(409).json(EXISTENTE);

    let criado;
    try {
      criado = await banco.transacao(async (t) => {
        const x = await t.consulta(
          `INSERT INTO usuarios (nome, email, senha_hash, papel, status, aprovado_por, aprovado_em)
           VALUES (?, ?, ?, ?, 'ativo', ?, NOW())`,
          [nome, emailNovo, SEM_SENHA, papel, req.usuario.id]
        );
        const usuario = { id: x.insertId, nome, email: emailNovo, papel, status: "ativo" };
        const url = await acesso.criarLinkDeSenha(t, usuario.id, req.ipCliente, minutosDoLink);
        await auditar(t, req, "criar", "usuario", usuario.id, { depois: { nome, email: emailNovo, papel, status: "ativo" } });
        return { usuario, url };
      });
    } catch (e) {
      if (e.code === "ER_DUP_ENTRY") return res.status(409).json(EXISTENTE);
      throw e;
    }
    email.contaCriada(criado.usuario, criado.url, req.usuario.nome).catch((e) => console.error("Falha no e-mail de conta criada:", e.message));
    res.status(201).json({
      usuario: usuarioDaResposta(criado.usuario),
      mensagem: `Conta criada. Enviamos para ${emailNovo} um link para a pessoa criar a senha (vale ${config.linkAdministradorHoras} horas).`
    });
  });

  // POST /api/admin/usuarios/:id/redefinir-senha
  // Manda um link de nova senha (24 h) e derruba todas as sessões da pessoa.
  r.post("/usuarios/:id/redefinir-senha", async (req, res) => {
    const id = idDaRota(req);
    if (!id) return res.status(400).json({ erro: "id", mensagem: "Usuário inválido." });
    const alvo = await banco.primeira("SELECT id, nome, email, papel, status FROM usuarios WHERE id = ?", [id]);
    if (!alvo) return res.status(404).json({ erro: "nao_encontrado", mensagem: "Usuário não encontrado." });
    if (alvo.status !== "ativo") return res.status(409).json({ erro: "estado", mensagem: "Só contas ativas podem receber o link de nova senha." });

    const url = await banco.transacao(async (t) => {
      const link = await acesso.criarLinkDeSenha(t, id, req.ipCliente, minutosDoLink);
      await t.consulta("UPDATE sessoes SET encerrada_em = NOW() WHERE usuario_id = ? AND encerrada_em IS NULL", [id]);
      await auditar(t, req, "redefinir_senha", "usuario", id, null);
      return link;
    });
    email.redefinicaoPeloAdministrador(alvo, url).catch((e) => console.error("Falha no e-mail de nova senha:", e.message));
    res.json({ mensagem: `Enviamos para ${alvo.email} um link para criar uma nova senha (vale ${config.linkAdministradorHoras} horas). As sessões abertas dessa pessoa foram encerradas.` });
  });

  // POST /api/admin/usuarios/:id/papel — { papel } — muda o papel de conta ativa.
  // (A rota /aprovar também muda o papel e continua funcionando.)
  r.post("/usuarios/:id/papel", async (req, res) => {
    const id = idDaRota(req);
    const papel = req.body?.papel;
    if (!id) return res.status(400).json({ erro: "id", mensagem: "Usuário inválido." });
    if (!PAPEIS.includes(papel)) return invalido(res, "papel", "Papel deve ser administrador ou funcionário.");

    const resultado = await banco.transacao(async (t) => {
      const alvo = await t.primeira("SELECT id, nome, email, papel, status FROM usuarios WHERE id = ? FOR UPDATE", [id]);
      if (!alvo) return "nao_encontrado";
      if (alvo.status !== "ativo") return "estado";
      if (alvo.papel === "administrador" && papel !== "administrador") {
        const outros = await t.primeira(
          "SELECT COUNT(*) AS total FROM usuarios WHERE papel = 'administrador' AND status = 'ativo' AND id <> ? FOR UPDATE",
          [id]
        );
        if (Number(outros.total) === 0) return "ultimo_admin";
      }
      if (alvo.papel !== papel) {
        await t.consulta("UPDATE usuarios SET papel = ? WHERE id = ?", [papel, id]);
        await auditar(t, req, "mudar_papel", "usuario", id, { antes: { papel: alvo.papel }, depois: { papel } });
      }
      return { ...alvo, papel };
    });
    if (resultado === "nao_encontrado") return res.status(404).json({ erro: "nao_encontrado", mensagem: "Usuário não encontrado." });
    if (resultado === "estado") return res.status(409).json({ erro: "estado", mensagem: "Só contas ativas podem mudar de papel." });
    if (resultado === "ultimo_admin") {
      return res.status(400).json({ erro: "ultimo_admin", mensagem: "Você é o único administrador ativo. Promova outra pessoa antes de mudar esse papel." });
    }
    res.json({ ok: true, usuario: usuarioDaResposta(resultado) });
  });

  // POST /api/admin/usuarios/:id/aprovar — { papel } (também serve para mudar o papel)
  r.post("/usuarios/:id/aprovar", async (req, res) => {
    const id = idDaRota(req);
    const papel = req.body?.papel;
    if (!id) return res.status(400).json({ erro: "id", mensagem: "Usuário inválido." });
    if (!PAPEIS.includes(papel)) return res.status(400).json({ erro: "papel", mensagem: "Papel deve ser administrador ou funcionário." });

    const alvo = await banco.primeira("SELECT id, nome, email, papel, status FROM usuarios WHERE id = ?", [id]);
    if (!alvo) return res.status(404).json({ erro: "nao_encontrado", mensagem: "Usuário não encontrado." });
    if (alvo.id === req.usuario.id && papel !== "administrador" && (await outrosAdminsAtivos(alvo.id)) === 0) {
      return res.status(409).json({ erro: "ultimo_admin", mensagem: "Você é o único administrador. Promova outra pessoa antes de mudar o seu papel." });
    }

    await banco.consulta(
      `UPDATE usuarios
          SET papel = ?, status = 'ativo',
              aprovado_por = IF(status = 'ativo', aprovado_por, ?),
              aprovado_em  = IF(status = 'ativo', aprovado_em, NOW())
        WHERE id = ?`,
      [papel, req.usuario.id, id]
    );
    await auditar(banco, req, alvo.status === "ativo" ? "mudar_papel" : "aprovar", "usuario", id, { antes: { papel: alvo.papel, status: alvo.status }, depois: { papel, status: "ativo" } });
    if (alvo.status !== "ativo") {
      email.contaAprovada({ ...alvo, papel }).catch((e) => console.error("Falha no e-mail de aprovação:", e.message));
    }
    res.json({ ok: true });
  });

  // POST /api/admin/usuarios/:id/recusar — só cadastros pendentes
  r.post("/usuarios/:id/recusar", async (req, res) => {
    const id = idDaRota(req);
    if (!id) return res.status(400).json({ erro: "id", mensagem: "Usuário inválido." });
    const resultado = await banco.consulta("UPDATE usuarios SET status = 'recusado' WHERE id = ? AND status = 'pendente'", [id]);
    if (resultado.affectedRows !== 1) return res.status(409).json({ erro: "estado", mensagem: "Só cadastros pendentes podem ser recusados." });
    await auditar(banco, req, "recusar", "usuario", id, null);
    res.json({ ok: true });
  });

  // POST /api/admin/usuarios/:id/desativar — tira o acesso e encerra as sessões
  r.post("/usuarios/:id/desativar", async (req, res) => {
    const id = idDaRota(req);
    if (!id) return res.status(400).json({ erro: "id", mensagem: "Usuário inválido." });
    if (id === req.usuario.id) return res.status(409).json({ erro: "proprio", mensagem: "Você não pode desativar a própria conta." });
    const resultado = await banco.consulta("UPDATE usuarios SET status = 'desativado' WHERE id = ? AND status = 'ativo'", [id]);
    if (resultado.affectedRows !== 1) return res.status(409).json({ erro: "estado", mensagem: "Só contas ativas podem ser desativadas." });
    await acesso.encerrarTodasAsSessoes(id);
    await auditar(banco, req, "desativar", "usuario", id, null);
    res.json({ ok: true });
  });

  // GET /api/admin/bloqueios — bloqueios em vigor
  r.get("/bloqueios", async (req, res) => {
    const bloqueios = await banco.consulta(
      `SELECT ip, MAX(permanente) AS permanente, MAX(fim) AS ate, MAX(inicio) AS desde,
              SUBSTRING_INDEX(GROUP_CONCAT(motivo ORDER BY inicio DESC SEPARATOR '\\n'), '\\n', 1) AS motivo,
              TIMESTAMPDIFF(SECOND, NOW(), MAX(fim)) AS segundos_restantes
         FROM bloqueios_ip
        WHERE liberado_em IS NULL AND (permanente = 1 OR fim > NOW())
        GROUP BY ip
        ORDER BY desde DESC`
    );
    res.json({
      seuIp: req.ipCliente,
      bloqueios: bloqueios.map((b) => ({ ...b, permanente: Number(b.permanente) === 1, segundos_restantes: b.segundos_restantes == null ? null : Number(b.segundos_restantes) }))
    });
  });

  // POST /api/admin/bloqueios/liberar — { ip }
  r.post("/bloqueios/liberar", async (req, res) => {
    const ip = typeof req.body?.ip === "string" ? req.body.ip.trim() : "";
    if (!ip || ip.length > 45) return res.status(400).json({ erro: "ip", mensagem: "IP inválido." });
    const r2 = await banco.procedure("sp_liberar_ip", [ip, req.usuario.id]);
    if (Number(r2?.liberados)) await auditar(banco, req, "liberar", "bloqueio_ip", ip, null);
    res.json({ ok: true, liberados: Number(r2?.liberados || 0) });
  });

  // PUT /api/admin/config — { diasAlerta } (inteiro de 1 a 30)
  r.put("/config", async (req, res) => {
    const diasAlerta = lerDiasAlerta(req.body?.diasAlerta);
    if (diasAlerta == null) {
      return invalido(res, "diasAlerta", `Dias de alerta: informe um número inteiro de ${DIAS_ALERTA_MIN} a ${DIAS_ALERTA_MAX}.`);
    }
    const novo = await banco.transacao(async (t) => {
      const antes = await lerConfig(t);
      await t.consulta(
        `INSERT INTO configuracoes (chave, valor, atualizado_por) VALUES ('dias_alerta', ?, ?) AS novo
         ON DUPLICATE KEY UPDATE valor = novo.valor, atualizado_por = novo.atualizado_por`,
        [String(diasAlerta), req.usuario.id]
      );
      await auditar(t, req, "editar", "configuracao", "dias_alerta", { antes: { diasAlerta: antes.diasAlerta }, depois: { diasAlerta } });
      return lerConfig(t);
    });
    res.json({ config: novo });
  });

  return r;
}
