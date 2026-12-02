// Rotas de autenticação: cadastro, login, sair, recuperar senha.
import { Router } from "express";
import {
  gerarHashSenha, conferirSenha, gastarTempoDeSenha, hashToken,
  SENHA_MINIMA, SENHA_MAXIMA
} from "../seguranca.js";
import { ipDaRequisicao } from "../acesso.js";
import { auditar } from "../auditoria.js";
import { recusarSemSessao } from "../permissoes.js";

// Contas criadas pelo administrador começam sem senha utilizável: este valor
// não é um hash scrypt, então nenhuma senha confere com ele. A pessoa cria a
// senha pelo link enviado por e-mail.
export const SEM_SENHA = "!sem-senha";

export const EMAIL_RE = /^[^\s@<>()[\]\\,;:"]{1,64}@[^\s@<>()[\]\\,;:"]{1,180}\.[a-z]{2,24}$/i;

export function normalizarEmail(v) {
  return typeof v === "string" ? v.trim().toLowerCase() : "";
}

export function senhaValida(senha) {
  return typeof senha === "string" && senha.length >= SENHA_MINIMA && senha.length <= SENHA_MAXIMA;
}

export function usuarioPublico(u) {
  return { id: u.id, nome: u.nome, email: u.email, papel: u.papel };
}

function minutos(segundos) {
  return Math.max(1, Math.ceil((segundos || 60) / 60));
}

export function rotasAuth({ banco, config, acesso, email }) {
  const r = Router();

  // ---------------------------------------------------------------------------
  // Bloqueio por IP antes de qualquer tentativa (o banimento permanente é
  // tratado para toda a /api em app.js).
  // ---------------------------------------------------------------------------
  async function barrarSeBloqueado(req, res, emailInformado) {
    const ip = ipDaRequisicao(req);
    const v = await acesso.verificar(ip, emailInformado);
    if (v.permanente) {
      res.status(403).json({ erro: "ip_banido", mensagem: "Acesso bloqueado para esta rede. Fale com o administrador da gráfica." });
      return true;
    }
    if (v.bloqueadoAte) {
      await acesso.registrar(ip, emailInformado, false, "ip_bloqueado");
      res.status(429).json({
        erro: "ip_bloqueado",
        segundos: v.segundos,
        mensagem: `Muitas tentativas erradas. Tente de novo em ${minutos(v.segundos)} min.`
      });
      return true;
    }
    if (v.emailTravado) {
      await acesso.registrar(ip, emailInformado, false, "email_travado");
      res.status(429).json({
        erro: "email_travado",
        mensagem: "Muitas tentativas erradas para este e-mail. Espere 15 minutos ou use \"Esqueci minha senha\"."
      });
      return true;
    }
    return false;
  }

  // Responde a uma falha de login, já considerando se ela gerou bloqueio.
  function responderFalha(res, registro, mensagem) {
    if (registro.resultado === "permanente") {
      return res.status(403).json({ erro: "ip_banido", mensagem: "Acesso bloqueado para esta rede. Fale com o administrador da gráfica." });
    }
    if (registro.resultado === "temporario") {
      return res.status(429).json({
        erro: "ip_bloqueado",
        segundos: registro.segundos,
        mensagem: `Muitas tentativas erradas. Tente de novo em ${minutos(registro.segundos)} min.`
      });
    }
    return res.status(401).json({ erro: "credenciais", mensagem, tentativasRestantes: registro.restantes });
  }

  // Confere a senha. Conta ainda sem senha (criada pelo administrador) gasta o
  // mesmo tempo de uma conferência normal, para não se diferenciar pela demora.
  async function senhaConfere(senha, guardado) {
    if (typeof guardado !== "string" || !guardado.startsWith("scrypt$")) {
      await gastarTempoDeSenha(senha);
      return false;
    }
    return conferirSenha(senha, guardado);
  }

  // Conta encontrada e senha certa: decide pelo status.
  async function concluirLogin(req, res, usuario) {
    const ip = ipDaRequisicao(req);
    if (usuario.status === "pendente") {
      await acesso.registrar(ip, usuario.email, false, "conta_pendente");
      return res.status(403).json({ erro: "conta_pendente", mensagem: "Sua conta ainda está aguardando a aprovação do administrador." });
    }
    if (usuario.status !== "ativo") {
      await acesso.registrar(ip, usuario.email, false, "conta_inativa");
      return res.status(403).json({ erro: "conta_inativa", mensagem: "Esta conta não tem acesso ao MazFlow. Fale com o administrador." });
    }
    await acesso.registrar(ip, usuario.email, true, "login");
    await acesso.criarSessao(res, usuario.id, ip, req.get("user-agent"));
    return res.json({ usuario: usuarioPublico(usuario) });
  }

  // O e-mail do dono vira administrador ativo enquanto não existir outro administrador ativo.
  async function statusInicial(emailNovo) {
    if (!config.donoEmail || emailNovo !== config.donoEmail) return { status: "pendente", papel: "funcionario" };
    const admin = await banco.primeira("SELECT id FROM usuarios WHERE papel = 'administrador' AND status = 'ativo' LIMIT 1");
    return admin ? { status: "pendente", papel: "funcionario" } : { status: "ativo", papel: "administrador" };
  }

  async function avisarAdmins(novo) {
    const admins = await banco.consulta("SELECT nome, email FROM usuarios WHERE papel = 'administrador' AND status = 'ativo'");
    for (const admin of admins) {
      email.novoCadastroParaAprovar(admin, novo).catch((e) => console.error("Falha ao avisar admin:", e.message));
    }
  }

  // ---------------------------------------------------------------------------
  // GET /api/auth/eu — quem está logado
  // ---------------------------------------------------------------------------
  r.get("/eu", (req, res) => {
    if (!req.usuario) return recusarSemSessao(req, res);
    res.json({ usuario: usuarioPublico(req.usuario) });
  });

  // ---------------------------------------------------------------------------
  // POST /api/auth/cadastro — { nome, email, senha }
  // ---------------------------------------------------------------------------
  r.post("/cadastro", async (req, res) => {
    const ip = ipDaRequisicao(req);
    const nome = typeof req.body?.nome === "string" ? req.body.nome.trim().replace(/\s+/g, " ") : "";
    const emailNovo = normalizarEmail(req.body?.email);
    const senha = req.body?.senha;

    if (nome.length < 2 || nome.length > 120) return res.status(400).json({ erro: "nome", mensagem: "Informe seu nome (2 a 120 caracteres)." });
    if (!EMAIL_RE.test(emailNovo) || emailNovo.length > 190) return res.status(400).json({ erro: "email", mensagem: "Informe um e-mail válido." });
    if (!senhaValida(senha)) return res.status(400).json({ erro: "senha", mensagem: `A senha precisa ter de ${SENHA_MINIMA} a ${SENHA_MAXIMA} caracteres.` });

    if (await barrarSeBloqueado(req, res, null)) return;
    if (await acesso.contarRecentes({ ip, motivo: "cadastro", minutos: 60 }) >= 10) {
      return res.status(429).json({ erro: "limite", mensagem: "Muitos cadastros feitos desta rede. Tente de novo mais tarde." });
    }
    await acesso.registrar(ip, emailNovo, true, "cadastro");

    const existente = await banco.primeira("SELECT id, nome, email FROM usuarios WHERE email = ?", [emailNovo]);
    if (existente) {
      // Mesma resposta de um cadastro novo, para não revelar quem tem conta.
      email.cadastroDuplicado(existente).catch((e) => console.error("Falha no e-mail:", e.message));
      return res.status(202).json({ pendente: true, mensagem: "Cadastro recebido. Você poderá entrar assim que o administrador aprovar." });
    }

    const { status, papel } = await statusInicial(emailNovo);
    const senhaHash = await gerarHashSenha(senha);
    const resultado = await banco.consulta(
      "INSERT INTO usuarios (nome, email, senha_hash, papel, status, aprovado_em) VALUES (?, ?, ?, ?, ?, IF(? = 'ativo', NOW(), NULL))",
      [nome, emailNovo, senhaHash, papel, status, status]
    );
    const novo = { id: resultado.insertId, nome, email: emailNovo, papel, status };

    if (status === "ativo") {
      await acesso.criarSessao(res, novo.id, ip, req.get("user-agent"));
      return res.status(201).json({ usuario: usuarioPublico(novo) });
    }
    await avisarAdmins(novo);
    return res.status(202).json({ pendente: true, mensagem: "Cadastro recebido. Você poderá entrar assim que o administrador aprovar." });
  });

  // ---------------------------------------------------------------------------
  // POST /api/auth/login — { email, senha }
  // ---------------------------------------------------------------------------
  r.post("/login", async (req, res) => {
    const ip = ipDaRequisicao(req);
    const emailLogin = normalizarEmail(req.body?.email);
    const senha = req.body?.senha;
    if (!emailLogin || typeof senha !== "string" || !senha || senha.length > SENHA_MAXIMA || emailLogin.length > 190) {
      return res.status(400).json({ erro: "dados", mensagem: "Informe e-mail e senha." });
    }

    if (await barrarSeBloqueado(req, res, emailLogin)) return;

    const usuario = await banco.primeira(
      "SELECT id, nome, email, papel, status, senha_hash FROM usuarios WHERE email = ?",
      [emailLogin]
    );
    if (!usuario) {
      await gastarTempoDeSenha(senha);
      const reg = await acesso.registrar(ip, emailLogin, false, "email_inexistente");
      return responderFalha(res, reg, "E-mail ou senha incorretos.");
    }
    if (!(await senhaConfere(senha, usuario.senha_hash))) {
      const reg = await acesso.registrar(ip, emailLogin, false, "senha_incorreta");
      return responderFalha(res, reg, "E-mail ou senha incorretos.");
    }
    return concluirLogin(req, res, usuario);
  });

  // ---------------------------------------------------------------------------
  // POST /api/auth/sair
  // ---------------------------------------------------------------------------
  r.post("/sair", async (req, res) => {
    await acesso.encerrarSessao(req, res);
    res.json({ ok: true });
  });

  // ---------------------------------------------------------------------------
  // POST /api/auth/esqueci — { email } — sempre a mesma resposta
  // ---------------------------------------------------------------------------
  const RESPOSTA_ESQUECI = { ok: true, mensagem: "Se este e-mail tiver conta ativa no MazFlow, enviamos um link para criar uma nova senha. Confira também o spam." };

  r.post("/esqueci", async (req, res) => {
    const ip = ipDaRequisicao(req);
    const emailPedido = normalizarEmail(req.body?.email);
    if (!EMAIL_RE.test(emailPedido)) return res.status(400).json({ erro: "email", mensagem: "Informe um e-mail válido." });

    if (await barrarSeBloqueado(req, res, null)) return;
    const pedidosIp = await acesso.contarRecentes({ ip, motivo: "recuperacao", minutos: 60 });
    const pedidosEmail = await acesso.contarRecentes({ email: emailPedido, motivo: "recuperacao", minutos: 60 });
    if (pedidosIp >= 5 || pedidosEmail >= 3) {
      return res.status(429).json({ erro: "limite", mensagem: "Muitos pedidos de recuperação. Espere uma hora e tente de novo." });
    }
    await acesso.registrar(ip, emailPedido, true, "recuperacao");

    const usuario = await banco.primeira("SELECT id, nome, email FROM usuarios WHERE email = ? AND status = 'ativo'", [emailPedido]);
    if (usuario) {
      const url = await acesso.criarLinkDeSenha(banco, usuario.id, ip, config.redefinicaoMinutos);
      email.redefinirSenha(usuario, url).catch((e) => console.error("Falha ao enviar e-mail de redefinição:", e.message));
    }
    res.json(RESPOSTA_ESQUECI);
  });

  // ---------------------------------------------------------------------------
  // POST /api/auth/redefinir — { token, senha }
  // ---------------------------------------------------------------------------
  r.post("/redefinir", async (req, res) => {
    const ip = ipDaRequisicao(req);
    const token = req.body?.token;
    const senha = req.body?.senha;
    if (typeof token !== "string" || !token || token.length > 100) return res.status(400).json({ erro: "token", mensagem: "Link inválido." });
    if (!senhaValida(senha)) return res.status(400).json({ erro: "senha", mensagem: `A senha precisa ter de ${SENHA_MINIMA} a ${SENHA_MAXIMA} caracteres.` });

    if (await barrarSeBloqueado(req, res, null)) return;

    const pedido = await banco.primeira(
      `SELECT r.id, r.usuario_id, u.email
         FROM redefinicoes_senha r
         JOIN usuarios u ON u.id = r.usuario_id
        WHERE r.token_hash = ? AND r.usado_em IS NULL AND r.expira_em > NOW() AND u.status = 'ativo'`,
      [hashToken(token)]
    );
    if (!pedido) {
      const reg = await acesso.registrar(ip, null, false, "token_invalido");
      if (reg.resultado !== "ok") return responderFalha(res, reg, "");
      return res.status(400).json({ erro: "token", mensagem: "Este link expirou ou já foi usado. Peça um novo em \"Esqueci minha senha\"." });
    }

    // Marca o token como usado antes de trocar a senha (evita uso duplo em paralelo).
    const marcado = await banco.consulta("UPDATE redefinicoes_senha SET usado_em = NOW() WHERE id = ? AND usado_em IS NULL", [pedido.id]);
    if (marcado.affectedRows !== 1) return res.status(400).json({ erro: "token", mensagem: "Este link já foi usado." });

    await banco.consulta("UPDATE usuarios SET senha_hash = ? WHERE id = ?", [await gerarHashSenha(senha), pedido.usuario_id]);
    await acesso.encerrarTodasAsSessoes(pedido.usuario_id);
    await acesso.registrar(ip, pedido.email, true, "senha_redefinida");
    res.json({ ok: true, mensagem: "Senha alterada. Entre com a nova senha." });
  });

  // ---------------------------------------------------------------------------
  // POST /api/auth/senha — { senhaAtual, novaSenha } — trocar a própria senha
  //
  // Senha atual errada responde 400 (e não 401: a página trata 401 como sessão
  // perdida) e conta como tentativa errada de login para o bloqueio do IP
  // (motivo 'senha_incorreta' em sp_registrar_tentativa). Deu certo: as OUTRAS
  // sessões da pessoa são encerradas e a atual continua.
  // ---------------------------------------------------------------------------
  r.post("/senha", async (req, res) => {
    if (!req.usuario) return recusarSemSessao(req, res);
    const ip = ipDaRequisicao(req);
    const senhaAtual = req.body?.senhaAtual;
    const novaSenha = req.body?.novaSenha;

    if (!senhaValida(novaSenha)) {
      return res.status(400).json({ erro: "senha_fraca", mensagem: `A nova senha precisa ter de ${SENHA_MINIMA} a ${SENHA_MAXIMA} caracteres.` });
    }
    if (typeof senhaAtual !== "string" || !senhaAtual || senhaAtual.length > SENHA_MAXIMA) {
      return res.status(400).json({ erro: "senha_atual", mensagem: "A senha atual não confere." });
    }
    if (await barrarSeBloqueado(req, res, req.usuario.email)) return;

    const guardado = await banco.primeira("SELECT senha_hash FROM usuarios WHERE id = ?", [req.usuario.id]);
    if (!(await senhaConfere(senhaAtual, guardado?.senha_hash))) {
      const reg = await acesso.registrar(ip, req.usuario.email, false, "senha_incorreta");
      if (reg.resultado !== "ok") return responderFalha(res, reg, "");
      return res.status(400).json({ erro: "senha_atual", mensagem: "A senha atual não confere.", tentativasRestantes: reg.restantes });
    }

    const novoHash = await gerarHashSenha(novaSenha);
    await banco.transacao(async (t) => {
      await t.consulta("UPDATE usuarios SET senha_hash = ? WHERE id = ?", [novoHash, req.usuario.id]);
      // Links de redefinição pendentes deixam de valer.
      await t.consulta("UPDATE redefinicoes_senha SET usado_em = NOW() WHERE usuario_id = ? AND usado_em IS NULL", [req.usuario.id]);
      await t.consulta(
        "UPDATE sessoes SET encerrada_em = NOW() WHERE usuario_id = ? AND id <> ? AND encerrada_em IS NULL",
        [req.usuario.id, req.usuario.sessao_id]
      );
      await auditar(t, req, "trocar_senha", "usuario", req.usuario.id, null);
    });
    await acesso.registrar(ip, req.usuario.email, true, "senha_trocada");
    res.json({ mensagem: "Senha alterada. Se a sua conta estava aberta em outro aparelho, ele foi desconectado." });
  });

  return r;
}
