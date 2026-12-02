// Fase 3 — requisitos restantes: inatividade da sessão, permissões,
// troca de senha, contas criadas pelo administrador, material duplicado,
// histórico preservado, última alteração, conta recorrente e dias de alerta.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { prepararAmbiente, criarDono, criarFuncionario, DONO } from "./ajuda.js";

let amb;
before(async () => { amb = await prepararAmbiente(); });
after(async () => { await amb?.fechar(); });
beforeEach(async () => { await amb.limpar(); });

const PAPEL = { nome: "Papel couché 170g A3", unidade: "folha", preco_unitario: 0.95, quantidade_estoque: 500, estoque_minimo: 200 };
const LANC = { data: "2026-11-17", descricao: "Banner 3x1m — Padaria", categoria: "Comunicação visual", tipo: "entrada", valor: 420 };
const SEM_PERMISSAO = { erro: "sem_permissao", mensagem: "Somente o administrador pode fazer isso." };
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/;

async function funcionarioLogado(dono, ip = "10.2.2.2") {
  const f = await criarFuncionario(amb, dono);
  const nav = amb.navegador(ip);
  await nav.post("/api/auth/login", { email: f.email, senha: f.senha });
  return Object.assign(nav, { usuarioId: f.id });
}

function urlDoEmail(tipo) {
  const e = amb.emails.filter((x) => x.tipo === tipo).pop();
  if (!e) return null;
  return e.args.find((a) => typeof a === "string" && a.includes("?redefinir="));
}
function tokenDoEmail(tipo) {
  const url = urlDoEmail(tipo);
  return url ? new URL(url).searchParams.get("redefinir") : null;
}

// ============================================ 1. RNF05 — inatividade ======

test("sessão parada há mais de 30 min expira, é apagada e responde sessao_expirada", async () => {
  const dono = await criarDono(amb);
  await amb.banco.consulta("UPDATE sessoes SET ultimo_uso_em = NOW() - INTERVAL 31 MINUTE");
  const r = await dono.get("/api/dados");
  assert.equal(r.status, 401);
  assert.deepEqual(r.json, { erro: "sessao_expirada", mensagem: "Sua sessão expirou por inatividade. Entre novamente." });
  const n = await amb.banco.primeira("SELECT COUNT(*) AS n FROM sessoes");
  assert.equal(Number(n.n), 0);
  assert.equal((await dono.get("/api/auth/eu")).status, 401);
});

test("sessão expirada também barra /api/auth/eu e as rotas de administrador", async () => {
  const dono = await criarDono(amb);
  const cookie = dono.cookie;
  await amb.banco.consulta("UPDATE sessoes SET ultimo_uso_em = NOW() - INTERVAL 45 MINUTE");
  const eu = await dono.get("/api/auth/eu");
  assert.equal(eu.status, 401);
  assert.equal(eu.json.erro, "sessao_expirada");
  dono.cookie = cookie; // mesmo cookie de novo: a sessão já foi apagada
  assert.equal((await dono.get("/api/admin/usuarios")).status, 401);
});

test("cada requisição renova o último uso (no máximo 1 gravação por minuto)", async () => {
  const dono = await criarDono(amb);
  await amb.banco.consulta("UPDATE sessoes SET ultimo_uso_em = NOW() - INTERVAL 29 MINUTE");
  assert.equal((await dono.get("/api/dados")).status, 200);
  let s = await amb.banco.primeira("SELECT TIMESTAMPDIFF(SECOND, ultimo_uso_em, NOW()) AS parado FROM sessoes");
  assert.ok(Number(s.parado) <= 5, `renovou? parado=${s.parado}`);

  // Usada há 20 s: não grava de novo (poupa o banco).
  await amb.banco.consulta("UPDATE sessoes SET ultimo_uso_em = NOW() - INTERVAL 20 SECOND");
  assert.equal((await dono.get("/api/dados")).status, 200);
  s = await amb.banco.primeira("SELECT TIMESTAMPDIFF(SECOND, ultimo_uso_em, NOW()) AS parado FROM sessoes");
  assert.ok(Number(s.parado) >= 19, `não deveria regravar: parado=${s.parado}`);
});

test("a validade máxima de 7 dias continua valendo", async () => {
  const dono = await criarDono(amb);
  await amb.banco.consulta("UPDATE sessoes SET expira_em = NOW() - INTERVAL 1 MINUTE");
  assert.equal((await dono.get("/api/dados")).status, 401);
});

// ======================================= 2. RN08 / RF09 — permissões ======

test("funcionário registra lançamentos e orçamentos, mas não edita, apaga nem mexe em contas", async () => {
  const dono = await criarDono(amb);
  const m = (await dono.post("/api/materiais", PAPEL)).json.material;
  const conta = (await dono.post("/api/contas", { nome: "Aluguel", valor: 3200, vencimento: "2026-11-20" })).json.conta;
  const func = await funcionarioLogado(dono);

  const l = await func.post("/api/lancamentos", LANC);
  assert.equal(l.status, 201);
  const o = await func.post("/api/orcamentos", { nomeServico: "Catálogo", cliente: "Aurora", margem: 40, itens: [{ materialId: m.id, quantidade: 10 }] });
  assert.equal(o.status, 201);

  const recusas = [
    await func.put(`/api/lancamentos/${l.json.lancamento.id}`, { ...LANC, valor: 1 }),
    await func.del(`/api/lancamentos/${l.json.lancamento.id}`),
    await func.post("/api/contas", { nome: "Água", valor: 95, vencimento: "2026-11-29" }),
    await func.del(`/api/contas/${conta.id}`),
    await func.post(`/api/contas/${conta.id}/pagar`, { data: "2026-11-17" }),
    await func.post(`/api/contas/${conta.id}/desfazer`, {}),
    await func.del(`/api/orcamentos/${o.json.orcamento.id}`),
    await func.post("/api/materiais", { ...PAPEL, nome: "Outro" }),
    await func.put(`/api/materiais/${m.id}`, PAPEL),
    await func.del(`/api/materiais/${m.id}`)
  ];
  for (const r of recusas) {
    assert.equal(r.status, 403);
    assert.deepEqual(r.json, SEM_PERMISSAO);
  }
  // Nada mudou.
  const l2 = await amb.banco.primeira("SELECT valor, excluido_em FROM lancamentos WHERE id = ?", [l.json.lancamento.id]);
  assert.equal(Number(l2.valor), 420);
  assert.equal(l2.excluido_em, null);
  const contas = await amb.banco.primeira("SELECT COUNT(*) AS n FROM contas_fixas WHERE status = 'pendente'");
  assert.equal(Number(contas.n), 1);
});

test("GET /api/dados do funcionário não traz contas nem o histórico do fluxo", async () => {
  const dono = await criarDono(amb);
  await dono.post("/api/materiais", PAPEL);
  await dono.post("/api/contas", { nome: "Aluguel", valor: 3200, vencimento: "2026-11-20" });
  await dono.post("/api/lancamentos", LANC);
  const func = await funcionarioLogado(dono);
  const d = (await func.get("/api/dados")).json;
  assert.deepEqual(d.contasFixas, []);
  assert.deepEqual(d.historicoFluxo, []);
  assert.equal(d.lancamentos.length, 1);
  assert.equal(d.materiais.length, 1);
  assert.deepEqual(d.config, { diasAlerta: 3 });

  const dDono = (await dono.get("/api/dados")).json;
  assert.equal(dDono.contasFixas.length, 1);
  assert.equal(dDono.historicoFluxo.length, 5);
});

test("o administrador continua editando e apagando lançamentos", async () => {
  const dono = await criarDono(amb);
  const func = await funcionarioLogado(dono);
  const l = (await func.post("/api/lancamentos", LANC)).json.lancamento;
  assert.equal((await dono.put(`/api/lancamentos/${l.id}`, { ...LANC, valor: 99 })).json.lancamento.valor, 99);
  assert.equal((await dono.del(`/api/lancamentos/${l.id}`)).status, 200);
});

// ============================================ 3. RF11.5 — trocar senha ====

test("trocar a própria senha encerra as outras sessões e mantém a atual", async () => {
  const dono = await criarDono(amb);
  const outro = amb.navegador("10.4.4.4");
  assert.equal((await outro.post("/api/auth/login", { email: DONO, senha: "senha-forte-123" })).status, 200);

  const r = await dono.post("/api/auth/senha", { senhaAtual: "senha-forte-123", novaSenha: "nova-senha-456" });
  assert.equal(r.status, 200);
  assert.equal(typeof r.json.mensagem, "string");
  assert.equal((await dono.get("/api/auth/eu")).status, 200);   // a atual continua
  assert.equal((await outro.get("/api/auth/eu")).status, 401);  // a outra caiu

  const nav = amb.navegador("10.4.4.5");
  assert.equal((await nav.post("/api/auth/login", { email: DONO, senha: "senha-forte-123" })).status, 401);
  assert.equal((await nav.post("/api/auth/login", { email: DONO, senha: "nova-senha-456" })).status, 200);
  const aud = await amb.banco.primeira("SELECT COUNT(*) AS n FROM auditoria WHERE entidade = 'usuario' AND acao = 'trocar_senha'");
  assert.equal(Number(aud.n), 1);
});

test("trocar senha: senha atual errada é 400 (não 401) e nova senha curta é senha_fraca", async () => {
  const dono = await criarDono(amb);
  const errada = await dono.post("/api/auth/senha", { senhaAtual: "nao-e-essa", novaSenha: "nova-senha-456" });
  assert.equal(errada.status, 400);
  assert.equal(errada.json.erro, "senha_atual");
  assert.equal(errada.json.mensagem, "A senha atual não confere.");

  const fraca = await dono.post("/api/auth/senha", { senhaAtual: "senha-forte-123", novaSenha: "1234567" });
  assert.equal(fraca.status, 400);
  assert.equal(fraca.json.erro, "senha_fraca");
  assert.equal(typeof fraca.json.mensagem, "string");

  assert.equal((await dono.get("/api/auth/eu")).status, 200);
  assert.equal((await amb.navegador().post("/api/auth/senha", { senhaAtual: "a", novaSenha: "nova-senha-456" })).status, 401);
});

test("trocar senha: errar a senha atual conta para o bloqueio do IP", async () => {
  const dono = await criarDono(amb, "10.13.0.1");
  let r;
  for (let i = 0; i < 5; i++) r = await dono.post("/api/auth/senha", { senhaAtual: "chute-" + i, novaSenha: "nova-senha-456" });
  assert.equal(r.status, 429);
  assert.equal(r.json.erro, "ip_bloqueado");
  const t = await amb.banco.primeira("SELECT COUNT(*) AS n FROM tentativas_login WHERE ip = '10.13.0.1' AND motivo = 'senha_incorreta'");
  assert.equal(Number(t.n), 5);
  // Bloqueado: nem a senha certa troca.
  assert.equal((await dono.post("/api/auth/senha", { senhaAtual: "senha-forte-123", novaSenha: "nova-senha-456" })).status, 429);
});

// =========================== 4. RF11.3 — administrador gerencia contas ====

test("administrador cria conta já ativa e a pessoa define a senha pelo link de 24 h", async () => {
  const dono = await criarDono(amb);
  amb.emails.length = 0;
  const r = await dono.post("/api/admin/usuarios", { nome: "Carla Souza", email: " Carla@Grafica.test ", papel: "funcionario" });
  assert.equal(r.status, 201);
  assert.deepEqual(Object.keys(r.json.usuario).sort(), ["email", "id", "nome", "papel", "status"]);
  assert.equal(r.json.usuario.email, "carla@grafica.test");
  assert.equal(r.json.usuario.status, "ativo");
  assert.equal(r.json.usuario.papel, "funcionario");
  assert.equal(typeof r.json.mensagem, "string");

  const url = urlDoEmail("contaCriada");
  assert.ok(url && url.startsWith(amb.config.appUrl + "/?redefinir="), url);
  const validade = await amb.banco.primeira("SELECT TIMESTAMPDIFF(MINUTE, NOW(), expira_em) AS min FROM redefinicoes_senha");
  assert.ok(Number(validade.min) >= 1438 && Number(validade.min) <= 1440, `validade ${validade.min} min`);

  // Sem senha ainda: não entra com nada.
  const nav = amb.navegador("10.14.0.1");
  assert.equal((await nav.post("/api/auth/login", { email: "carla@grafica.test", senha: "qualquer-coisa" })).status, 401);

  const token = tokenDoEmail("contaCriada");
  assert.equal((await nav.post("/api/auth/redefinir", { token, senha: "senha-da-carla" })).status, 200);
  const l = await nav.post("/api/auth/login", { email: "carla@grafica.test", senha: "senha-da-carla" });
  assert.equal(l.status, 200);
  assert.equal(l.json.usuario.papel, "funcionario");
  // Uso único.
  assert.equal((await nav.post("/api/auth/redefinir", { token, senha: "outra-senha-789" })).status, 400);

  const aud = await amb.banco.primeira("SELECT COUNT(*) AS n FROM auditoria WHERE entidade = 'usuario' AND acao = 'criar'");
  assert.equal(Number(aud.n), 1);
});

test("criar conta: e-mail repetido é 409, dados ruins 400, funcionário 403", async () => {
  const dono = await criarDono(amb);
  const dup = await dono.post("/api/admin/usuarios", { nome: "Outro Dono", email: DONO.toUpperCase(), papel: "administrador" });
  assert.equal(dup.status, 409);
  assert.deepEqual(dup.json, { erro: "email_existente", mensagem: "Já existe uma conta com esse e-mail." });

  for (const ruim of [
    { nome: "A", email: "a@grafica.test", papel: "funcionario" },
    { nome: "Ana", email: "nao-e-email", papel: "funcionario" },
    { nome: "Ana", email: "ana@grafica.test", papel: "dono" }
  ]) {
    assert.equal((await dono.post("/api/admin/usuarios", ruim)).status, 400, JSON.stringify(ruim));
  }
  const func = await funcionarioLogado(dono);
  assert.equal((await func.post("/api/admin/usuarios", { nome: "Ana", email: "ana@grafica.test", papel: "administrador" })).status, 403);
  const n = await amb.banco.primeira("SELECT COUNT(*) AS n FROM usuarios");
  assert.equal(Number(n.n), 2);
});

test("administrador manda link de redefinição (24 h) e derruba as sessões da pessoa", async () => {
  const dono = await criarDono(amb);
  const func = await funcionarioLogado(dono);
  amb.emails.length = 0;
  const r = await dono.post(`/api/admin/usuarios/${func.usuarioId}/redefinir-senha`, {});
  assert.equal(r.status, 200);
  assert.equal(typeof r.json.mensagem, "string");
  assert.equal((await func.get("/api/auth/eu")).status, 401);

  const validade = await amb.banco.primeira("SELECT TIMESTAMPDIFF(MINUTE, NOW(), expira_em) AS min FROM redefinicoes_senha WHERE usado_em IS NULL");
  assert.ok(Number(validade.min) >= 1438 && Number(validade.min) <= 1440);
  const nav = amb.navegador("10.15.0.1");
  assert.equal((await nav.post("/api/auth/redefinir", { token: tokenDoEmail("redefinicaoPeloAdministrador"), senha: "senha-nova-func" })).status, 200);
  assert.equal((await nav.post("/api/auth/login", { email: "func@grafica.test", senha: "senha-nova-func" })).status, 200);

  assert.equal((await dono.post("/api/admin/usuarios/999/redefinir-senha", {})).status, 404);
});

test("mudar papel pela rota /papel e proteção do último administrador", async () => {
  const dono = await criarDono(amb);
  const func = await funcionarioLogado(dono);
  const eu = (await dono.get("/api/auth/eu")).json.usuario;

  const ultimo = await dono.post(`/api/admin/usuarios/${eu.id}/papel`, { papel: "funcionario" });
  assert.equal(ultimo.status, 400);
  assert.equal(ultimo.json.erro, "ultimo_admin");

  assert.equal((await dono.post(`/api/admin/usuarios/${func.usuarioId}/papel`, { papel: "chefe" })).status, 400);
  const promovido = await dono.post(`/api/admin/usuarios/${func.usuarioId}/papel`, { papel: "administrador" });
  assert.equal(promovido.status, 200);
  // A pessoa promovida já pode editar lançamentos (o papel é lido a cada requisição).
  const l = (await func.post("/api/lancamentos", LANC)).json.lancamento;
  assert.equal((await func.put(`/api/lancamentos/${l.id}`, { ...LANC, valor: 1 })).status, 200);

  // Agora há outro administrador: o dono pode virar funcionário.
  assert.equal((await dono.post(`/api/admin/usuarios/${eu.id}/papel`, { papel: "funcionario" })).status, 200);
  const aud = await amb.banco.primeira("SELECT COUNT(*) AS n FROM auditoria WHERE acao = 'mudar_papel'");
  assert.equal(Number(aud.n), 2);
});

test("mudar papel de conta que não está ativa é recusado", async () => {
  const dono = await criarDono(amb);
  await amb.navegador("10.1.1.1").post("/api/auth/cadastro", { nome: "Pendente", email: "pend@grafica.test", senha: "senha-pendente" });
  const u = (await dono.get("/api/admin/usuarios")).json.usuarios.find((x) => x.email === "pend@grafica.test");
  assert.equal((await dono.post(`/api/admin/usuarios/${u.id}/papel`, { papel: "administrador" })).status, 409);
});

test("GET /api/admin/usuarios devolve id, nome, email, papel, status e criado_em", async () => {
  const dono = await criarDono(amb);
  const u = (await dono.get("/api/admin/usuarios")).json.usuarios[0];
  for (const campo of ["id", "nome", "email", "papel", "status", "criado_em"]) assert.ok(campo in u, campo);
});

// ================================= 5. RF02.2 — material duplicado ==========

test("material com nome já cadastrado (sem diferenciar maiúsculas e espaços) é 409", async () => {
  const dono = await criarDono(amb);
  const a = (await dono.post("/api/materiais", PAPEL)).json.material;
  const b = (await dono.post("/api/materiais", { ...PAPEL, nome: "Espiral 17mm" })).json.material;

  const dup = await dono.post("/api/materiais", { ...PAPEL, nome: "  papel COUCHÉ 170g a3 " });
  assert.equal(dup.status, 409);
  assert.deepEqual(dup.json, { erro: "material_duplicado", mensagem: "Já existe um material com esse nome." });

  const dupPut = await dono.put(`/api/materiais/${b.id}`, { ...PAPEL, nome: "PAPEL COUCHÉ 170G A3" });
  assert.equal(dupPut.status, 409);
  assert.equal(dupPut.json.erro, "material_duplicado");

  // Editar o próprio material mantendo o nome é permitido.
  assert.equal((await dono.put(`/api/materiais/${a.id}`, { ...PAPEL, nome: "Papel Couché 170g A3", preco_unitario: 1 })).status, 200);

  // Depois de apagado, o nome pode ser usado de novo.
  assert.equal((await dono.del(`/api/materiais/${a.id}`)).status, 200);
  assert.equal((await dono.post("/api/materiais", PAPEL)).status, 201);
});

// ============================== 6. RN10 / RF02.5 — histórico preservado ===

test("apagar lançamento é exclusão lógica: some das telas e do histórico, mas fica no banco", async () => {
  const dono = await criarDono(amb);
  const mesPassado = (await amb.banco.primeira("SELECT DATE_FORMAT(CURDATE() - INTERVAL 1 MONTH, '%Y-%m-10') AS d")).d;
  const l = (await dono.post("/api/lancamentos", { ...LANC, data: mesPassado, valor: 1000 })).json.lancamento;
  assert.equal((await dono.del(`/api/lancamentos/${l.id}`)).status, 200);

  const linha = await amb.banco.primeira("SELECT excluido_em FROM lancamentos WHERE id = ?", [l.id]);
  assert.ok(linha && linha.excluido_em, "a linha continua no banco, marcada como excluída");
  const d = (await dono.get("/api/dados")).json;
  assert.equal(d.lancamentos.length, 0);
  assert.deepEqual(d.historicoFluxo[4], { entradas: 0, saidas: 0 });
  assert.equal((await dono.put(`/api/lancamentos/${l.id}`, LANC)).status, 404);
  assert.equal((await dono.del(`/api/lancamentos/${l.id}`)).status, 404);
});

test("views e relatórios ignoram registros excluídos", async () => {
  const dono = await criarDono(amb);
  const hoje = (await amb.banco.primeira("SELECT DATE_FORMAT(CURDATE(), '%Y-%m-%d') AS d")).d;
  const l = (await dono.post("/api/lancamentos", { ...LANC, data: hoje, valor: 500 })).json.lancamento;
  await dono.del(`/api/lancamentos/${l.id}`);
  const fluxo = await amb.banco.primeira("SELECT entradas FROM vw_fluxo_mensal WHERE mes = DATE_FORMAT(CURDATE(), '%Y-%m-01')");
  assert.equal(Number(fluxo.entradas), 0);

  const m = (await dono.post("/api/materiais", { ...PAPEL, quantidade_estoque: 1, estoque_minimo: 10 })).json.material;
  assert.equal(Number((await amb.banco.primeira("SELECT COUNT(*) AS n FROM vw_materiais_em_falta")).n), 1);
  await dono.del(`/api/materiais/${m.id}`);
  assert.equal(Number((await amb.banco.primeira("SELECT COUNT(*) AS n FROM vw_materiais_em_falta")).n), 0);
});

test("mudar o preço de um material não muda orçamentos já salvos", async () => {
  const dono = await criarDono(amb);
  const m = (await dono.post("/api/materiais", PAPEL)).json.material;
  const o = (await dono.post("/api/orcamentos", { nomeServico: "Panfletos", cliente: "Ótica Real", margem: 50, itens: [{ materialId: m.id, quantidade: 10 }] })).json.orcamento;
  assert.equal(o.custoMateriais, 9.5);
  assert.equal(o.itens[0].precoUnitario, 0.95);

  await dono.put(`/api/materiais/${m.id}`, { ...PAPEL, preco_unitario: 2 });
  const salvo = (await dono.get("/api/dados")).json.orcamentos[0];
  assert.equal(salvo.custoMateriais, 9.5);
  assert.equal(salvo.valorSugerido, 19);
  assert.equal(salvo.itens[0].precoUnitario, 0.95);
  const item = await amb.banco.primeira("SELECT preco_unitario FROM orcamento_itens");
  assert.equal(Number(item.preco_unitario), 0.95);
  const vw = await amb.banco.primeira("SELECT custo_materiais FROM vw_orcamentos WHERE id = ?", [o.id]);
  assert.equal(Number(vw.custo_materiais), 9.5);

  // Um orçamento novo usa o preço novo.
  const novo = (await dono.post("/api/orcamentos", { nomeServico: "Panfletos 2", cliente: "Ótica Real", margem: 50, itens: [{ materialId: m.id, quantidade: 10 }] })).json.orcamento;
  assert.equal(novo.custoMateriais, 20);
});

test("material usado em orçamento pode ser apagado (lógico) e o orçamento mantém o nome dele", async () => {
  const dono = await criarDono(amb);
  const m = (await dono.post("/api/materiais", PAPEL)).json.material;
  await dono.post("/api/orcamentos", { nomeServico: "Catálogo", cliente: "Móveis Aurora", margem: 40, itens: [{ materialId: m.id, quantidade: 10 }] });
  assert.equal((await dono.del(`/api/materiais/${m.id}`)).status, 200);

  const d = (await dono.get("/api/dados")).json;
  assert.equal(d.materiais.length, 0);
  const item = d.orcamentos[0].itens[0];
  assert.equal(item.materialId, m.id);
  assert.equal(item.materialNome, PAPEL.nome);
  assert.equal(item.unidade, PAPEL.unidade);
  // Não dá para fazer orçamento novo com material apagado.
  assert.equal((await dono.post("/api/orcamentos", { nomeServico: "X", cliente: "Y", margem: 40, itens: [{ materialId: m.id, quantidade: 1 }] })).status, 400);
  assert.equal((await dono.put(`/api/materiais/${m.id}`, PAPEL)).status, 404);
});

test("apagar orçamento é exclusão lógica: itens ficam guardados", async () => {
  const dono = await criarDono(amb);
  const m = (await dono.post("/api/materiais", PAPEL)).json.material;
  const o = (await dono.post("/api/orcamentos", { nomeServico: "Catálogo", cliente: "Aurora", margem: 40, itens: [{ materialId: m.id, quantidade: 10 }] })).json.orcamento;
  assert.equal((await dono.del(`/api/orcamentos/${o.id}`)).status, 200);
  assert.equal((await dono.get("/api/dados")).json.orcamentos.length, 0);
  const linha = await amb.banco.primeira("SELECT excluido_em FROM orcamentos WHERE id = ?", [o.id]);
  assert.ok(linha.excluido_em);
  assert.equal(Number((await amb.banco.primeira("SELECT COUNT(*) AS n FROM orcamento_itens")).n), 1);
  assert.equal((await dono.del(`/api/orcamentos/${o.id}`)).status, 404);
  assert.equal(Number((await amb.banco.primeira("SELECT COUNT(*) AS n FROM vw_orcamentos")).n), 0);
});

// ============================================ 7. RF09.4 — última alteração ==

test("cada registro traz quem fez a última alteração e quando", async () => {
  const dono = await criarDono(amb);
  const func = await funcionarioLogado(dono);
  const l = (await func.post("/api/lancamentos", LANC)).json.lancamento;
  assert.equal(l.atualizadoPor, "Funcionário");
  assert.match(l.atualizadoEm, ISO);

  await dono.put(`/api/lancamentos/${l.id}`, { ...LANC, valor: 99 });
  const m = (await dono.post("/api/materiais", PAPEL)).json.material;
  await dono.post("/api/contas", { nome: "Aluguel", valor: 3200, vencimento: "2026-11-20" });
  await func.post("/api/orcamentos", { nomeServico: "Catálogo", cliente: "Aurora", margem: 40, itens: [{ materialId: m.id, quantidade: 1 }] });

  const d = (await dono.get("/api/dados")).json;
  assert.equal(d.lancamentos[0].atualizadoPor, "Dono da Gráfica");
  assert.equal(d.materiais[0].atualizadoPor, "Dono da Gráfica");
  assert.equal(d.contasFixas[0].atualizadoPor, "Dono da Gráfica");
  assert.equal(d.orcamentos[0].atualizadoPor, "Funcionário");
  for (const r of [d.lancamentos[0], d.materiais[0], d.contasFixas[0], d.orcamentos[0]]) assert.match(r.atualizadoEm, ISO);

  // Registro antigo, sem autor gravado: null.
  await amb.banco.consulta("UPDATE lancamentos SET atualizado_por = NULL");
  assert.equal((await dono.get("/api/dados")).json.lancamentos[0].atualizadoPor, null);
});

test("o horário da última alteração é o do banco, em ISO (UTC)", async () => {
  const dono = await criarDono(amb);
  const l = (await dono.post("/api/lancamentos", LANC)).json.lancamento;
  const agora = await amb.banco.primeira("SELECT UNIX_TIMESTAMP(NOW()) AS t");
  const diferenca = Math.abs(new Date(l.atualizadoEm).getTime() / 1000 - Number(agora.t));
  assert.ok(diferenca <= 5, `diferença de ${diferenca}s`);
});

// =============================================== 8. RF04.4 — recorrente ====

test("conta: recorrente vem true por padrão, aceita false e recusa valor inválido", async () => {
  const dono = await criarDono(amb);
  const a = (await dono.post("/api/contas", { nome: "Aluguel", valor: 3200, vencimento: "2026-11-20" })).json.conta;
  assert.equal(a.recorrente, true);
  assert.equal(a.pago, false);
  assert.equal(a.status, "pendente");
  const b = (await dono.post("/api/contas", { nome: "Conserto", valor: 300, vencimento: "2026-11-20", recorrente: false })).json.conta;
  assert.equal(b.recorrente, false);
  assert.equal((await dono.post("/api/contas", { nome: "X", valor: 1, vencimento: "2026-11-20", recorrente: "sim" })).status, 400);
  const d = (await dono.get("/api/dados")).json.contasFixas;
  assert.deepEqual(d.map((c) => c.recorrente), [true, false]);
});

test("pagar conta recorrente cria a do mês seguinte (último dia quando o mês é menor)", async () => {
  const dono = await criarDono(amb);
  const conta = (await dono.post("/api/contas", { nome: "Aluguel da gráfica", valor: 3200, vencimento: "2026-01-31" })).json.conta;
  const pago = await dono.post(`/api/contas/${conta.id}/pagar`, { data: "2026-01-30" });
  assert.equal(pago.status, 200);
  const p = pago.json.proxima;
  assert.ok(p);
  assert.equal(p.nome, "Aluguel da gráfica");
  assert.equal(p.valor, 3200);
  assert.equal(p.vencimento, "2026-02-28");
  assert.equal(p.pago, false);
  assert.equal(p.status, "pendente");
  assert.equal(p.recorrente, true);
  assert.equal(p.lancamentoId, null);
  assert.deepEqual(Object.keys(p).sort(), Object.keys(pago.json.conta).sort());

  const contas = (await dono.get("/api/dados")).json.contasFixas;
  assert.equal(contas.length, 2);
  const aud = await amb.banco.primeira("SELECT COUNT(*) AS n FROM auditoria WHERE entidade = 'conta_fixa' AND acao = 'criar' AND entidade_id = ?", [String(p.id)]);
  assert.equal(Number(aud.n), 1);
});

test("recorrência: datas de virada de ano, ano bissexto e dia comum", async () => {
  const dono = await criarDono(amb);
  const casos = [["2026-12-15", "2027-01-15"], ["2028-01-31", "2028-02-29"], ["2026-03-31", "2026-04-30"], ["2026-05-10", "2026-06-10"]];
  for (const [i, [venc, esperado]] of casos.entries()) {
    const c = (await dono.post("/api/contas", { nome: "Conta " + i, valor: 10, vencimento: venc })).json.conta;
    const r = await dono.post(`/api/contas/${c.id}/pagar`, { data: "2026-11-17" });
    assert.equal(r.json.proxima.vencimento, esperado, venc);
  }
});

test("recorrência: não duplica a conta do mês seguinte; desfazer não apaga a próxima", async () => {
  const dono = await criarDono(amb);
  const conta = (await dono.post("/api/contas", { nome: "Energia", valor: 680, vencimento: "2026-11-18" })).json.conta;
  const primeiro = (await dono.post(`/api/contas/${conta.id}/pagar`, { data: "2026-11-17" })).json;
  assert.ok(primeiro.proxima);

  const desfeito = await dono.post(`/api/contas/${conta.id}/desfazer`, {});
  assert.equal(desfeito.status, 200);
  let contas = (await dono.get("/api/dados")).json.contasFixas;
  assert.equal(contas.length, 2, "a próxima continua lá");

  const segundo = (await dono.post(`/api/contas/${conta.id}/pagar`, { data: "2026-11-18" })).json;
  assert.equal(segundo.proxima, null);
  contas = (await dono.get("/api/dados")).json.contasFixas;
  assert.equal(contas.length, 2);
});

test("conta não recorrente não gera a próxima", async () => {
  const dono = await criarDono(amb);
  const conta = (await dono.post("/api/contas", { nome: "Conserto da guilhotina", valor: 300, vencimento: "2026-11-20", recorrente: false })).json.conta;
  const r = await dono.post(`/api/contas/${conta.id}/pagar`, { data: "2026-11-17" });
  assert.equal(r.status, 200);
  assert.equal(r.json.proxima, null);
  assert.equal((await dono.get("/api/dados")).json.contasFixas.length, 1);
});

// ======================================= 9. RF05.1 — dias de alerta ========

test("dias de alerta: padrão 3, administrador muda, valor inválido é 400", async () => {
  const dono = await criarDono(amb);
  assert.deepEqual((await dono.get("/api/dados")).json.config, { diasAlerta: 3 });

  const r = await dono.put("/api/admin/config", { diasAlerta: 7 });
  assert.equal(r.status, 200);
  assert.deepEqual(r.json, { config: { diasAlerta: 7 } });
  assert.deepEqual((await dono.get("/api/dados")).json.config, { diasAlerta: 7 });

  for (const ruim of [0, 31, 2.5, "abc", null, -1]) {
    assert.equal((await dono.put("/api/admin/config", { diasAlerta: ruim })).status, 400, JSON.stringify(ruim));
  }
  assert.deepEqual((await dono.get("/api/dados")).json.config, { diasAlerta: 7 });

  const func = await funcionarioLogado(dono);
  assert.equal((await func.put("/api/admin/config", { diasAlerta: 10 })).status, 403);
  const aud = await amb.banco.primeira("SELECT COUNT(*) AS n FROM auditoria WHERE entidade = 'configuracao'");
  assert.equal(Number(aud.n), 1);
});

test("a view de contas a vencer usa os dias de alerta configurados", async () => {
  const dono = await criarDono(amb);
  const em5dias = (await amb.banco.primeira("SELECT DATE_FORMAT(CURDATE() + INTERVAL 5 DAY, '%Y-%m-%d') AS d")).d;
  await dono.post("/api/contas", { nome: "Aluguel", valor: 3200, vencimento: em5dias });
  assert.equal((await amb.banco.primeira("SELECT situacao FROM vw_contas_a_vencer")).situacao, "em dia");
  await dono.put("/api/admin/config", { diasAlerta: 5 });
  assert.equal((await amb.banco.primeira("SELECT situacao FROM vw_contas_a_vencer")).situacao, "vence em breve");
});
