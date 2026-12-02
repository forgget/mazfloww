-- =============================================================================
-- MazFlow · 04 · Contas fixas (ao pagar, gera um lançamento de saída)
-- Depende de: 03_lancamentos.sql
--
-- Conta recorrente (RF04.4): ao pagar uma conta com `recorrente = 1`, o
-- servidor cria a do mês seguinte (mesmo nome, valor e dia de vencimento; se o
-- mês não tiver o dia, usa o último dia do mês), se ela ainda não existir.
--
-- Contas fixas continuam com exclusão FÍSICA (o registro sai da tabela); o que
-- foi apagado fica guardado na tabela `auditoria`. O lançamento de uma conta
-- paga, esse sim, só é marcado como excluído.
--
-- A view vw_contas_a_vencer fica em 09_configuracoes.sql, porque usa os dias
-- de alerta configurados pelo administrador.
-- =============================================================================
USE mazflow;

CREATE TABLE IF NOT EXISTS contas_fixas (
  id             INT UNSIGNED   NOT NULL AUTO_INCREMENT,
  nome           VARCHAR(120)   NOT NULL,
  valor          DECIMAL(12,2)  NOT NULL,
  vencimento     DATE           NOT NULL,
  status         ENUM('pendente','pago') NOT NULL DEFAULT 'pendente',
  recorrente     TINYINT(1)     NOT NULL DEFAULT 1 COMMENT '1 = ao pagar, cria a do mês seguinte',
  lancamento_id  INT UNSIGNED   NULL,
  criado_por          INT UNSIGNED   NULL COMMENT 'quem cadastrou (usuarios.id)',
  criado_em           DATETIME       NOT NULL DEFAULT CURRENT_TIMESTAMP,
  atualizado_por      INT UNSIGNED   NULL COMMENT 'quem fez a última alteração (usuarios.id)',
  atualizado_em       DATETIME       NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY ix_contas_fixas_vencimento (vencimento),
  CONSTRAINT fk_contas_fixas_lancamento FOREIGN KEY (lancamento_id)
    REFERENCES lancamentos (id) ON DELETE SET NULL,
  CONSTRAINT fk_contas_fixas_atualizador FOREIGN KEY (atualizado_por) REFERENCES usuarios (id) ON DELETE SET NULL,
  CONSTRAINT ck_contas_fixas_valor CHECK (valor > 0)
) ENGINE=InnoDB;

-- Bancos criados antes da Fase 3 ganham as colunas novas (não apaga nada).
CALL sp_migrar_coluna('contas_fixas', 'recorrente',
  'ALTER TABLE contas_fixas ADD COLUMN recorrente TINYINT(1) NOT NULL DEFAULT 1 AFTER status',
  NULL);
CALL sp_migrar_coluna('contas_fixas', 'atualizado_por',
  'ALTER TABLE contas_fixas ADD COLUMN atualizado_por INT UNSIGNED NULL AFTER criado_em, ADD CONSTRAINT fk_contas_fixas_atualizador FOREIGN KEY (atualizado_por) REFERENCES usuarios (id) ON DELETE SET NULL',
  NULL);

INSERT INTO contas_fixas (id, nome, valor, vencimento, status, recorrente, lancamento_id) VALUES
  (1, 'Aluguel da gráfica',       3200.00, CURDATE() + INTERVAL 3 DAY,  'pendente', 1, NULL),
  (2, 'Energia elétrica',         680.00,  CURDATE() + INTERVAL 1 DAY,  'pendente', 1, NULL),
  (3, 'Internet fibra 500MB',     189.90,  CURDATE() + INTERVAL 8 DAY,  'pendente', 1, NULL),
  (4, 'Água',                     95.00,   CURDATE() + INTERVAL 12 DAY, 'pendente', 1, NULL),
  (5, 'Manutenção da plotter',    350.00,  CURDATE() - INTERVAL 2 DAY,  'pendente', 0, NULL),
  (6, 'Contador',                 520.00,  CURDATE() - INTERVAL 6 DAY,  'pago',     1, NULL),
  (7, 'Licença CorelDRAW + RIP',  189.00,  CURDATE() - INTERVAL 9 DAY,  'pago',     1, NULL);
