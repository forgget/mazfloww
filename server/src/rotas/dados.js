// Dados da gráfica: materiais, lançamentos, contas fixas e orçamentos.
// Todas as rotas exigem login (verificado em app.js). Toda alteração é
// validada e registrada na auditoria, na mesma transação.
//
// Permissões (RN08 / RF09):
//   funcionário    lê, registra lançamentos e salva orçamentos;
//   administrador  também edita/apaga lançamentos, cuida das contas fixas,
//                  apaga orçamentos e mexe em materiais.
//
// Histórico preservado (RN10): apagar lançamento, material ou orçamento só
// marca `excluido_em`; as consultas ignoram o que foi excluído. Contas fixas
// continuam com exclusão física (o registro apagado fica na auditoria).
import { Router } from "express";
import { auditar } from "../auditoria.js";
import { exigirAdmin } from "../permissoes.js";
import { lerConfig } from "../configuracoes.js";
import * as v from "../validar.js";

export const CATEGORIAS = ["Impressão", "Acabamento", "Comunicação visual", "Material", "Manutenção", "Outros"];
const MAX_VALOR = 9999999999.99; // DECIMAL(12,2)
const MAX_MATERIAL = 99999999.99; // DECIMAL(10,2)

// ------------------------------------------------- linha do banco -> página --
// RF09.4: quem fez a última alteração (nome ou null) e quando (ISO, UTC).
// O horário vem como UNIX_TIMESTAMP do próprio MySQL, então não depende do
// fuso horário configurado no servidor do banco.
const iso = (ts) => (ts == null ? null : new Date(Number(ts) * 1000).toISOString());
const autoria = (r) => ({ atualizadoPor: r.atualizado_por_nome ?? null, atualizadoEm: iso(r.atualizado_ts) });

const paraMaterial = (r) => ({
  id: r.id, nome: r.nome, unidade: r.unidade,
  preco_unitario: Number(r.preco_unitario),
  quantidade_estoque: Number(r.quantidade_estoque),
  estoque_minimo: Number(r.estoque_minimo),
  ...autoria(r)
});
const paraLancamento = (r) => ({
  id: r.id, data: r.data, descricao: r.descricao, categoria: r.categoria, tipo: r.tipo, valor: Number(r.valor),
  ...autoria(r)
});
const paraConta = (r) => ({
  id: r.id, nome: r.nome, valor: Number(r.valor), vencimento: r.vencimento,
  status: r.status, pago: r.status === "pago", recorrente: Number(r.recorrente) === 1,
  lancamentoId: r.lancamento_id,
  ...autoria(r)
});
// Cada item traz o preço guardado quando o orçamento foi salvo e o nome do
// material (mesmo que ele tenha sido apagado depois).
const paraOrcamento = (r, itens) => ({
  id: r.id, nomeServico: r.nome_servico, cliente: r.cliente, data: r.data, margem: Number(r.margem),
  itens: itens.map((i) => ({
    materialId: i.material_id,
    quantidade: Number(i.quantidade),
    precoUnitario: Number(i.preco_unitario),
    materialNome: i.material_nome,
    unidade: i.unidade
  })),
  custoMateriais: Number(r.custo_materiais), valorSugerido: Number(r.valor_sugerido),
  ...autoria(r)
});

// Sem os campos de autoria (para guardar "antes/depois" na auditoria).
const semAutoria = ({ atualizadoPor, atualizadoEm, ...resto }) => resto; // eslint-disable-line no-unused-vars

// Consultas de leitura (só registros não excluídos), com o nome de quem alterou.
const SQL_MATERIAL = `
  SELECT x.id, x.nome, x.unidade, x.preco_unitario, x.quantidade_estoque, x.estoque_minimo,
         ua.nome AS atualizado_por_nome, UNIX_TIMESTAMP(x.atualizado_em) AS atualizado_ts
    FROM materiais x LEFT JOIN usuarios ua ON ua.id = x.atualizado_por
   WHERE x.excluido_em IS NULL`;
const SQL_LANCAMENTO = `
  SELECT x.id, x.data, x.descricao, x.categoria, x.tipo, x.valor,
         ua.nome AS atualizado_por_nome, UNIX_TIMESTAMP(x.atualizado_em) AS atualizado_ts
    FROM lancamentos x LEFT JOIN usuarios ua ON ua.id = x.atualizado_por
   WHERE x.excluido_em IS NULL`;
const SQL_CONTA = `
  SELECT x.id, x.nome, x.valor, x.vencimento, x.status, x.recorrente, x.lancamento_id,
         ua.nome AS atualizado_por_nome, UNIX_TIMESTAMP(x.atualizado_em) AS atualizado_ts
    FROM contas_fixas x LEFT JOIN usuarios ua ON ua.id = x.atualizado_por
   WHERE 1 = 1`;
const SQL_ORCAMENTO = `
  SELECT x.id, x.nome_servico, x.cliente, x.data, x.margem, x.custo_materiais, x.valor_sugerido,
         ua.nome AS atualizado_por_nome, UNIX_TIMESTAMP(x.atualizado_em) AS atualizado_ts
    FROM orcamentos x LEFT JOIN usuarios ua ON ua.id = x.atualizado_por
   WHERE x.excluido_em IS NULL`;
const SQL_ITENS = `
  SELECT i.orcamento_id, i.material_id, i.quantidade, i.preco_unitario, m.nome AS material_nome, m.unidade
    FROM orcamento_itens i
    JOIN orcamentos o ON o.id = i.orcamento_id
    JOIN materiais m ON m.id = i.material_id
   WHERE o.excluido_em IS NULL`;

// Travas para alterar (FOR UPDATE só na tabela do registro).
const TRAVAR = {
  material: "SELECT id, nome, unidade, preco_unitario, quantidade_estoque, estoque_minimo FROM materiais WHERE id = ? AND excluido_em IS NULL FOR UPDATE",
  lancamento: "SELECT id, data, descricao, categoria, tipo, valor FROM lancamentos WHERE id = ? AND excluido_em IS NULL FOR UPDATE",
  conta: "SELECT id, nome, valor, vencimento, status, recorrente, lancamento_id FROM contas_fixas WHERE id = ? FOR UPDATE",
  orcamento: "SELECT id, nome_servico, cliente, valor_sugerido FROM orcamentos WHERE id = ? AND excluido_em IS NULL FOR UPDATE"
};

function naoEncontrado(res, o) {
  return res.status(404).json({ erro: "nao_encontrado", mensagem: `${o} não encontrado. Ele pode ter sido apagado por outra pessoa.` });
}

const MATERIAL_DUPLICADO = { erro: "material_duplicado", mensagem: "Já existe um material com esse nome." };

// Lê e valida os campos de cada tipo de registro.
function lerMaterial(b) {
  return {
    nome: v.texto(b.nome, "nome", "Nome", { max: 120 }),
    unidade: v.texto(b.unidade, "unidade", "Unidade", { max: 20 }),
    preco_unitario: v.numero(b.preco_unitario, "preco_unitario", "Preço", { max: MAX_MATERIAL }),
    quantidade_estoque: v.numero(b.quantidade_estoque, "quantidade_estoque", "Estoque", { max: MAX_MATERIAL }),
    estoque_minimo: v.numero(b.estoque_minimo, "estoque_minimo", "Estoque mínimo", { max: MAX_MATERIAL })
  };
}
function lerLancamento(b) {
  return {
    data: v.data(b.data, "data", "Data"),
    descricao: v.texto(b.descricao, "descricao", "Descrição", { max: 200 }),
    categoria: v.opcao(b.categoria, "categoria", "Categoria", CATEGORIAS),
    tipo: v.opcao(b.tipo, "tipo", "Tipo", ["entrada", "saida"]),
    valor: v.numero(b.valor, "valor", "Valor", { minExclusivo: true, max: MAX_VALOR })
  };
}

// RF02.2: já existe material (não excluído) com esse nome? Compara sem
// diferenciar maiúsculas/minúsculas e sem os espaços das pontas (o texto já
// chega normalizado por v.texto). Acentos contam: "Cola" ≠ "Colá".
async function nomeDeMaterialEmUso(t, nome, excetoId = 0) {
  const linha = await t.primeira(
    `SELECT id FROM materiais
      WHERE excluido_em IS NULL AND id <> ?
        AND LOWER(TRIM(nome)) COLLATE utf8mb4_0900_as_ci = LOWER(TRIM(?)) COLLATE utf8mb4_0900_as_ci
      LIMIT 1`,
    [excetoId, nome]
  );
  return Boolean(linha);
}

// RF04.4: vencimento da conta do mês seguinte — mesmo dia; se o mês não tiver
// esse dia (ex.: 31), o último dia do mês.
export function vencimentoDoMesSeguinte(vencimento) {
  const [ano, mes, dia] = vencimento.split("-").map(Number);
  const anoSeg = mes === 12 ? ano + 1 : ano;
  const mesSeg = mes === 12 ? 1 : mes + 1;
  const ultimoDia = new Date(Date.UTC(anoSeg, mesSeg, 0)).getUTCDate();
  const p2 = (n) => String(n).padStart(2, "0");
  return {
    vencimento: `${anoSeg}-${p2(mesSeg)}-${p2(Math.min(dia, ultimoDia))}`,
    inicioMes: `${anoSeg}-${p2(mesSeg)}-01`,
    fimMes: `${anoSeg}-${p2(mesSeg)}-${p2(ultimoDia)}`
  };
}

export function rotasDados({ banco }) {
  const r = Router();

  const ler = {
    material: async (t, id) => paraMaterial(await t.primeira(SQL_MATERIAL + " AND x.id = ?", [id])),
    lancamento: async (t, id) => paraLancamento(await t.primeira(SQL_LANCAMENTO + " AND x.id = ?", [id])),
    conta: async (t, id) => paraConta(await t.primeira(SQL_CONTA + " AND x.id = ?", [id])),
    orcamento: async (t, id) => paraOrcamento(
      await t.primeira(SQL_ORCAMENTO + " AND x.id = ?", [id]),
      await t.consulta(SQL_ITENS + " AND i.orcamento_id = ? ORDER BY i.id", [id])
    )
  };

  // ---------------------------------------------------------------------------
  // GET /api/dados — tudo que a página precisa para funcionar.
  // Funcionário não recebe as contas fixas nem o histórico do fluxo de caixa
  // (são só do administrador): vêm como listas vazias.
  // ---------------------------------------------------------------------------
  r.get("/dados", async (req, res) => {
    const admin = req.usuario.papel === "administrador";
    const [materiais, lancamentos, contas, orcamentos, itens, config, mesAtual] = await Promise.all([
      banco.consulta(SQL_MATERIAL + " ORDER BY x.nome"),
      banco.consulta(SQL_LANCAMENTO + " AND x.data >= CURDATE() - INTERVAL 400 DAY ORDER BY x.data DESC, x.id DESC"),
      admin ? banco.consulta(SQL_CONTA + " ORDER BY x.vencimento, x.id") : [],
      banco.consulta(SQL_ORCAMENTO + " ORDER BY x.id DESC"),
      banco.consulta(SQL_ITENS + " ORDER BY i.id"),
      lerConfig(banco),
      banco.primeira("SELECT DATE_FORMAT(CURDATE(), '%Y-%m-01') AS mes")
    ]);

    let historicoFluxo = [];
    if (admin) {
      // Histórico dos 5 meses anteriores: lançamentos + totais importados (fluxo_historico).
      const [ano, mes] = mesAtual.mes.split("-").map(Number);
      const meses = [];
      for (let i = 5; i >= 1; i--) {
        const d = new Date(Date.UTC(ano, mes - 1 - i, 1));
        meses.push(`${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-01`);
      }
      const somas = await banco.consulta(
        `SELECT mes, SUM(entradas) AS entradas, SUM(saidas) AS saidas FROM (
           SELECT DATE_FORMAT(data, '%Y-%m-01') AS mes,
                  SUM(CASE WHEN tipo = 'entrada' THEN valor ELSE 0 END) AS entradas,
                  SUM(CASE WHEN tipo = 'saida'   THEN valor ELSE 0 END) AS saidas
             FROM lancamentos
            WHERE data >= ? AND data < ? AND excluido_em IS NULL
            GROUP BY DATE_FORMAT(data, '%Y-%m-01')
           UNION ALL
           SELECT DATE_FORMAT(mes, '%Y-%m-01'), entradas, saidas FROM fluxo_historico WHERE mes >= ? AND mes < ?
         ) t GROUP BY mes`,
        [meses[0], mesAtual.mes, meses[0], mesAtual.mes]
      );
      const porMes = new Map(somas.map((s) => [s.mes, s]));
      historicoFluxo = meses.map((m) => ({ entradas: Number(porMes.get(m)?.entradas || 0), saidas: Number(porMes.get(m)?.saidas || 0) }));
    }

    const itensPorOrc = new Map();
    for (const i of itens) {
      if (!itensPorOrc.has(i.orcamento_id)) itensPorOrc.set(i.orcamento_id, []);
      itensPorOrc.get(i.orcamento_id).push(i);
    }

    res.json({
      materiais: materiais.map(paraMaterial),
      lancamentos: lancamentos.map(paraLancamento),
      contasFixas: contas.map(paraConta),
      orcamentos: orcamentos.map((o) => paraOrcamento(o, itensPorOrc.get(o.id) || [])),
      historicoFluxo,
      config
    });
  });

  // ------------------------------------------------------------ materiais ----
  r.post("/materiais", exigirAdmin, async (req, res) => {
    const m = lerMaterial(req.body || {});
    const novo = await banco.transacao(async (t) => {
      if (await nomeDeMaterialEmUso(t, m.nome)) return "duplicado";
      const x = await t.consulta(
        `INSERT INTO materiais (nome, unidade, preco_unitario, quantidade_estoque, estoque_minimo, criado_por, atualizado_por)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [m.nome, m.unidade, m.preco_unitario, m.quantidade_estoque, m.estoque_minimo, req.usuario.id, req.usuario.id]
      );
      await auditar(t, req, "criar", "material", x.insertId, { depois: m });
      return ler.material(t, x.insertId);
    });
    if (novo === "duplicado") return res.status(409).json(MATERIAL_DUPLICADO);
    res.status(201).json({ material: novo });
  });

  r.put("/materiais/:id", exigirAdmin, async (req, res) => {
    const id = v.id(req.params.id);
    const m = lerMaterial(req.body || {});
    const salvo = await banco.transacao(async (t) => {
      const antes = await t.primeira(TRAVAR.material, [id]);
      if (!antes) return null;
      if (await nomeDeMaterialEmUso(t, m.nome, id)) return "duplicado";
      await t.consulta(
        `UPDATE materiais
            SET nome = ?, unidade = ?, preco_unitario = ?, quantidade_estoque = ?, estoque_minimo = ?,
                atualizado_por = ?, atualizado_em = NOW()
          WHERE id = ?`,
        [m.nome, m.unidade, m.preco_unitario, m.quantidade_estoque, m.estoque_minimo, req.usuario.id, id]
      );
      await auditar(t, req, "editar", "material", id, { antes: semAutoria(paraMaterial(antes)), depois: m });
      return ler.material(t, id);
    });
    if (!salvo) return naoEncontrado(res, "Material");
    if (salvo === "duplicado") return res.status(409).json(MATERIAL_DUPLICADO);
    res.json({ material: salvo });
  });

  // Exclusão lógica: orçamentos antigos continuam mostrando o material.
  r.delete("/materiais/:id", exigirAdmin, async (req, res) => {
    const id = v.id(req.params.id);
    const ok = await banco.transacao(async (t) => {
      const antes = await t.primeira(TRAVAR.material, [id]);
      if (!antes) return false;
      await t.consulta("UPDATE materiais SET excluido_em = NOW(), atualizado_por = ? WHERE id = ?", [req.usuario.id, id]);
      await auditar(t, req, "apagar", "material", id, { antes: semAutoria(paraMaterial(antes)) });
      return true;
    });
    if (!ok) return naoEncontrado(res, "Material");
    res.json({ ok: true });
  });

  // ---------------------------------------------------------- lançamentos ----
  r.post("/lancamentos", async (req, res) => {
    const l = lerLancamento(req.body || {});
    const novo = await banco.transacao(async (t) => {
      const x = await t.consulta(
        "INSERT INTO lancamentos (data, descricao, categoria, tipo, valor, criado_por, atualizado_por) VALUES (?, ?, ?, ?, ?, ?, ?)",
        [l.data, l.descricao, l.categoria, l.tipo, l.valor, req.usuario.id, req.usuario.id]
      );
      await auditar(t, req, "criar", "lancamento", x.insertId, { depois: l });
      return ler.lancamento(t, x.insertId);
    });
    res.status(201).json({ lancamento: novo });
  });

  r.put("/lancamentos/:id", exigirAdmin, async (req, res) => {
    const id = v.id(req.params.id);
    const l = lerLancamento(req.body || {});
    const salvo = await banco.transacao(async (t) => {
      const antes = await t.primeira(TRAVAR.lancamento, [id]);
      if (!antes) return null;
      await t.consulta(
        `UPDATE lancamentos SET data = ?, descricao = ?, categoria = ?, tipo = ?, valor = ?,
                atualizado_por = ?, atualizado_em = NOW()
          WHERE id = ?`,
        [l.data, l.descricao, l.categoria, l.tipo, l.valor, req.usuario.id, id]
      );
      await auditar(t, req, "editar", "lancamento", id, { antes: semAutoria(paraLancamento(antes)), depois: l });
      return ler.lancamento(t, id);
    });
    if (!salvo) return naoEncontrado(res, "Lançamento");
    res.json({ lancamento: salvo });
  });

  // Exclusão lógica. Se o lançamento veio de uma conta paga, a conta volta a pendente.
  r.delete("/lancamentos/:id", exigirAdmin, async (req, res) => {
    const id = v.id(req.params.id);
    const resultado = await banco.transacao(async (t) => {
      const antes = await t.primeira(TRAVAR.lancamento, [id]);
      if (!antes) return null;
      const conta = await t.primeira("SELECT id FROM contas_fixas WHERE lancamento_id = ? FOR UPDATE", [id]);
      if (conta) {
        await t.consulta(
          "UPDATE contas_fixas SET status = 'pendente', lancamento_id = NULL, atualizado_por = ?, atualizado_em = NOW() WHERE id = ?",
          [req.usuario.id, conta.id]
        );
      }
      await t.consulta("UPDATE lancamentos SET excluido_em = NOW(), atualizado_por = ? WHERE id = ?", [req.usuario.id, id]);
      await auditar(t, req, "apagar", "lancamento", id, { antes: semAutoria(paraLancamento(antes)), contaReaberta: conta ? conta.id : null });
      return { contaId: conta ? conta.id : null };
    });
    if (!resultado) return naoEncontrado(res, "Lançamento");
    res.json({ ok: true, contaReabertaId: resultado.contaId });
  });

  // -------------------------------------------------------- contas fixas ----
  // Tudo de contas fixas é só do administrador.
  r.post("/contas", exigirAdmin, async (req, res) => {
    const b = req.body || {};
    const c = {
      nome: v.texto(b.nome, "nome", "Nome", { max: 120 }),
      valor: v.numero(b.valor, "valor", "Valor", { minExclusivo: true, max: MAX_VALOR }),
      vencimento: v.data(b.vencimento, "vencimento", "Vencimento"),
      recorrente: v.booleano(b.recorrente, "recorrente", "Conta recorrente", { padrao: true })
    };
    const nova = await banco.transacao(async (t) => {
      const x = await t.consulta(
        "INSERT INTO contas_fixas (nome, valor, vencimento, recorrente, criado_por, atualizado_por) VALUES (?, ?, ?, ?, ?, ?)",
        [c.nome, c.valor, c.vencimento, c.recorrente ? 1 : 0, req.usuario.id, req.usuario.id]
      );
      await auditar(t, req, "criar", "conta_fixa", x.insertId, { depois: c });
      return ler.conta(t, x.insertId);
    });
    res.status(201).json({ conta: nova });
  });

  // Exclusão física da conta; o lançamento dela (se paga) é excluído logicamente.
  r.delete("/contas/:id", exigirAdmin, async (req, res) => {
    const id = v.id(req.params.id);
    const ok = await banco.transacao(async (t) => {
      const antes = await t.primeira(TRAVAR.conta, [id]);
      if (!antes) return false;
      await t.consulta("DELETE FROM contas_fixas WHERE id = ?", [id]);
      if (antes.lancamento_id) {
        await t.consulta(
          "UPDATE lancamentos SET excluido_em = NOW(), atualizado_por = ? WHERE id = ? AND excluido_em IS NULL",
          [req.usuario.id, antes.lancamento_id]
        );
      }
      await auditar(t, req, "apagar", "conta_fixa", id, { antes: semAutoria(paraConta(antes)) });
      return true;
    });
    if (!ok) return naoEncontrado(res, "Conta");
    res.json({ ok: true });
  });

  // Pagar: cria o lançamento de saída e marca a conta como paga, juntos.
  // Conta recorrente: cria também a do mês seguinte (se ainda não existir uma
  // com o mesmo nome no mês seguinte). Tudo na mesma transação.
  r.post("/contas/:id/pagar", exigirAdmin, async (req, res) => {
    const id = v.id(req.params.id);
    const dataPagamento = v.data(req.body?.data, "data", "Data do pagamento");
    const resultado = await banco.transacao(async (t) => {
      const conta = await t.primeira(TRAVAR.conta, [id]);
      if (!conta) return null;
      if (conta.status === "pago") return "ja_paga";
      const x = await t.consulta(
        "INSERT INTO lancamentos (data, descricao, categoria, tipo, valor, criado_por, atualizado_por) VALUES (?, ?, 'Outros', 'saida', ?, ?, ?)",
        [dataPagamento, `${conta.nome} — conta fixa`.slice(0, 200), conta.valor, req.usuario.id, req.usuario.id]
      );
      await t.consulta(
        "UPDATE contas_fixas SET status = 'pago', lancamento_id = ?, atualizado_por = ?, atualizado_em = NOW() WHERE id = ?",
        [x.insertId, req.usuario.id, id]
      );
      await auditar(t, req, "pagar", "conta_fixa", id, { lancamentoId: x.insertId, valor: Number(conta.valor) });

      let proximaId = null;
      if (Number(conta.recorrente) === 1) {
        const seg = vencimentoDoMesSeguinte(conta.vencimento);
        const existe = await t.primeira(
          "SELECT id FROM contas_fixas WHERE nome = ? AND vencimento BETWEEN ? AND ? LIMIT 1 FOR UPDATE",
          [conta.nome, seg.inicioMes, seg.fimMes]
        );
        if (!existe) {
          const p = await t.consulta(
            "INSERT INTO contas_fixas (nome, valor, vencimento, recorrente, criado_por, atualizado_por) VALUES (?, ?, ?, 1, ?, ?)",
            [conta.nome, conta.valor, seg.vencimento, req.usuario.id, req.usuario.id]
          );
          proximaId = p.insertId;
          await auditar(t, req, "criar", "conta_fixa", proximaId, {
            depois: { nome: conta.nome, valor: Number(conta.valor), vencimento: seg.vencimento, recorrente: true },
            origem: "recorrencia", contaAnteriorId: id
          });
        }
      }
      return {
        conta: await ler.conta(t, id),
        lancamento: await ler.lancamento(t, x.insertId),
        proxima: proximaId ? await ler.conta(t, proximaId) : null
      };
    });
    if (!resultado) return naoEncontrado(res, "Conta");
    if (resultado === "ja_paga") return res.status(409).json({ erro: "estado", mensagem: "Esta conta já está paga." });
    res.json(resultado);
  });

  // Desfazer o pagamento: a conta volta a pendente e o lançamento é excluído
  // (logicamente). A conta do mês seguinte criada pela recorrência NÃO é
  // apagada — se não for mais necessária, o administrador apaga à mão.
  r.post("/contas/:id/desfazer", exigirAdmin, async (req, res) => {
    const id = v.id(req.params.id);
    const resultado = await banco.transacao(async (t) => {
      const conta = await t.primeira(TRAVAR.conta, [id]);
      if (!conta) return null;
      if (conta.status !== "pago") return "nao_paga";
      await t.consulta(
        "UPDATE contas_fixas SET status = 'pendente', lancamento_id = NULL, atualizado_por = ?, atualizado_em = NOW() WHERE id = ?",
        [req.usuario.id, id]
      );
      if (conta.lancamento_id) {
        await t.consulta(
          "UPDATE lancamentos SET excluido_em = NOW(), atualizado_por = ? WHERE id = ? AND excluido_em IS NULL",
          [req.usuario.id, conta.lancamento_id]
        );
      }
      await auditar(t, req, "desfazer_pagamento", "conta_fixa", id, { lancamentoApagado: conta.lancamento_id });
      return ler.conta(t, id);
    });
    if (!resultado) return naoEncontrado(res, "Conta");
    if (resultado === "nao_paga") return res.status(409).json({ erro: "estado", mensagem: "Esta conta não está paga." });
    res.json({ conta: resultado });
  });

  // ---------------------------------------------------------- orçamentos ----
  // O servidor recalcula custo e valor sugerido com os preços do banco:
  // não confia nos números enviados pelo navegador. O preço de cada material
  // fica guardado no item (RN10): mudar o preço depois não altera o orçamento.
  r.post("/orcamentos", async (req, res) => {
    const b = req.body || {};
    const nomeServico = v.texto(b.nomeServico, "nomeServico", "Serviço", { max: 160 });
    const cliente = v.texto(b.cliente, "cliente", "Cliente", { max: 120 });
    const margem = v.numero(b.margem, "margem", "Margem", { min: 0, max: 95 });
    if (!Array.isArray(b.itens) || b.itens.length < 1 || b.itens.length > 100) {
      throw new v.ErroValidacao("itens", "Adicione de 1 a 100 materiais ao orçamento.");
    }
    const itens = b.itens.map((i) => ({
      materialId: v.id(i?.materialId),
      quantidade: v.numero(i?.quantidade, "quantidade", "Quantidade", { minExclusivo: true, max: MAX_MATERIAL })
    }));

    const novo = await banco.transacao(async (t) => {
      let custo = 0;
      for (const i of itens) {
        const m = await t.primeira("SELECT preco_unitario FROM materiais WHERE id = ? AND excluido_em IS NULL", [i.materialId]);
        if (!m) throw new v.ErroValidacao("itens", "Um dos materiais do orçamento não existe mais.");
        i.precoUnitario = Number(m.preco_unitario);
        custo += i.precoUnitario * i.quantidade;
      }
      custo = Math.round(custo * 100) / 100;
      const valor = Math.round((custo / (1 - margem / 100)) * 100) / 100;
      const x = await t.consulta(
        `INSERT INTO orcamentos (nome_servico, cliente, data, margem, custo_materiais, valor_sugerido, criado_por, atualizado_por)
         VALUES (?, ?, CURDATE(), ?, ?, ?, ?, ?)`,
        [nomeServico, cliente, margem, custo, valor, req.usuario.id, req.usuario.id]
      );
      for (const i of itens) {
        await t.consulta(
          "INSERT INTO orcamento_itens (orcamento_id, material_id, quantidade, preco_unitario) VALUES (?, ?, ?, ?)",
          [x.insertId, i.materialId, i.quantidade, i.precoUnitario]
        );
      }
      await auditar(t, req, "criar", "orcamento", x.insertId, { nomeServico, cliente, margem, itens, valor });
      return ler.orcamento(t, x.insertId);
    });
    res.status(201).json({ orcamento: novo });
  });

  // Exclusão lógica: o orçamento e seus itens ficam guardados.
  r.delete("/orcamentos/:id", exigirAdmin, async (req, res) => {
    const id = v.id(req.params.id);
    const ok = await banco.transacao(async (t) => {
      const antes = await t.primeira(TRAVAR.orcamento, [id]);
      if (!antes) return false;
      await t.consulta("UPDATE orcamentos SET excluido_em = NOW(), atualizado_por = ? WHERE id = ?", [req.usuario.id, id]);
      await auditar(t, req, "apagar", "orcamento", id, { antes: { nomeServico: antes.nome_servico, cliente: antes.cliente, valor: Number(antes.valor_sugerido) } });
      return true;
    });
    if (!ok) return naoEncontrado(res, "Orçamento");
    res.json({ ok: true });
  });

  // Erros de validação viram resposta 400 com a mensagem do campo.
  // eslint-disable-next-line no-unused-vars
  r.use((erro, req, res, next) => {
    if (erro instanceof v.ErroValidacao) return res.status(400).json({ erro: "validacao", campo: erro.campo, mensagem: erro.message });
    next(erro);
  });

  return r;
}
