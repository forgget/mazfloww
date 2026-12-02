-- =============================================================================
-- MazFlow · 05 · Orçamentos e seus itens (materiais usados)
-- Depende de: 02_materiais.sql
--
-- Histórico preservado (RN10 / RF02.5):
--   * cada item guarda o `preco_unitario` do material NO MOMENTO em que o
--     orçamento foi salvo. Mudar o preço do material depois não altera
--     orçamentos antigos;
--   * "apagar" um orçamento só preenche `excluido_em` (exclusão lógica).
-- =============================================================================
USE mazflow;

CREATE TABLE IF NOT EXISTS orcamentos (
  id               INT UNSIGNED   NOT NULL AUTO_INCREMENT,
  nome_servico     VARCHAR(160)   NOT NULL,
  cliente          VARCHAR(120)   NOT NULL,
  data             DATE           NOT NULL,
  margem           DECIMAL(5,2)   NOT NULL COMMENT 'percentual sobre o preço de venda',
  custo_materiais  DECIMAL(12,2)  NOT NULL DEFAULT 0,
  valor_sugerido   DECIMAL(12,2)  NOT NULL DEFAULT 0,
  criado_por          INT UNSIGNED   NULL COMMENT 'quem cadastrou (usuarios.id)',
  criado_em           DATETIME       NOT NULL DEFAULT CURRENT_TIMESTAMP,
  atualizado_por      INT UNSIGNED   NULL COMMENT 'quem fez a última alteração (usuarios.id)',
  atualizado_em       DATETIME       NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  excluido_em         DATETIME       NULL COMMENT 'exclusão lógica: preenchido = apagado',
  PRIMARY KEY (id),
  CONSTRAINT fk_orcamentos_atualizador FOREIGN KEY (atualizado_por) REFERENCES usuarios (id) ON DELETE SET NULL,
  CONSTRAINT ck_orcamentos_margem CHECK (margem >= 0 AND margem <= 100)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS orcamento_itens (
  id             INT UNSIGNED   NOT NULL AUTO_INCREMENT,
  orcamento_id   INT UNSIGNED   NOT NULL,
  material_id    INT UNSIGNED   NOT NULL,
  quantidade     DECIMAL(10,2)  NOT NULL,
  preco_unitario DECIMAL(10,2)  NOT NULL COMMENT 'preço do material quando o orçamento foi salvo',
  PRIMARY KEY (id),
  CONSTRAINT fk_itens_orcamento FOREIGN KEY (orcamento_id)
    REFERENCES orcamentos (id) ON DELETE CASCADE,
  CONSTRAINT fk_itens_material FOREIGN KEY (material_id)
    REFERENCES materiais (id),
  CONSTRAINT ck_itens_quantidade CHECK (quantidade > 0)
) ENGINE=InnoDB;

-- Bancos criados antes da Fase 3 ganham as colunas novas (não apaga nada).
CALL sp_migrar_coluna('orcamentos', 'atualizado_por',
  'ALTER TABLE orcamentos ADD COLUMN atualizado_por INT UNSIGNED NULL AFTER criado_em, ADD CONSTRAINT fk_orcamentos_atualizador FOREIGN KEY (atualizado_por) REFERENCES usuarios (id) ON DELETE SET NULL',
  NULL);
CALL sp_migrar_coluna('orcamentos', 'excluido_em',
  'ALTER TABLE orcamentos ADD COLUMN excluido_em DATETIME NULL AFTER atualizado_em',
  NULL);

-- Itens antigos (sem o preço guardado) recebem o preço atual do material,
-- que é o melhor dado disponível. Procedure temporária: roda e é apagada.
DELIMITER $$

DROP PROCEDURE IF EXISTS sp_tmp_preco_dos_itens $$
CREATE PROCEDURE sp_tmp_preco_dos_itens()
  MODIFIES SQL DATA
BEGIN
  IF NOT EXISTS (SELECT 1 FROM information_schema.COLUMNS
                  WHERE TABLE_SCHEMA = DATABASE()
                    AND TABLE_NAME = 'orcamento_itens'
                    AND COLUMN_NAME = 'preco_unitario') THEN
    ALTER TABLE orcamento_itens ADD COLUMN preco_unitario DECIMAL(10,2) NULL AFTER quantidade;
    UPDATE orcamento_itens i
      JOIN materiais m ON m.id = i.material_id
       SET i.preco_unitario = m.preco_unitario;
    ALTER TABLE orcamento_itens MODIFY preco_unitario DECIMAL(10,2) NOT NULL COMMENT 'preço do material quando o orçamento foi salvo';
  END IF;
END $$

CALL sp_tmp_preco_dos_itens() $$
DROP PROCEDURE IF EXISTS sp_tmp_preco_dos_itens $$

DELIMITER ;

INSERT INTO orcamentos (id, nome_servico, cliente, data, margem) VALUES
  (1, 'Catálogo institucional 20 páginas', 'Móveis Aurora', CURDATE() - INTERVAL 2 DAY, 45);

-- O preço de cada item é o do material no dia em que o orçamento foi feito.
INSERT INTO orcamento_itens (orcamento_id, material_id, quantidade, preco_unitario) VALUES
  (1, 3,  220, 0.95),
  (1, 11, 12,  4.80),
  (1, 12, 20,  1.85),
  (1, 13, 20,  0.90);

-- Custo e valor sugerido calculados como no protótipo, com o preço guardado
-- em cada item (não o preço atual do material):
-- custo = soma(preço × quantidade); sugerido = custo / (1 − margem/100)
UPDATE orcamentos o
JOIN (
  SELECT orcamento_id, SUM(preco_unitario * quantidade) AS custo
  FROM orcamento_itens
  GROUP BY orcamento_id
) c ON c.orcamento_id = o.id
SET o.custo_materiais = c.custo,
    o.valor_sugerido  = IF(o.margem >= 100, c.custo, c.custo / (1 - o.margem / 100));

-- Orçamentos salvos (sem os apagados), com o custo recalculado pelos preços
-- guardados nos itens. O nome do material aparece mesmo que ele tenha sido
-- apagado depois.
CREATE OR REPLACE VIEW vw_orcamentos AS
SELECT o.id, o.nome_servico, o.cliente, o.data, o.margem,
       ROUND(COALESCE(SUM(i.preco_unitario * i.quantidade), 0), 2) AS custo_materiais,
       o.valor_sugerido,
       GROUP_CONCAT(m.nome ORDER BY i.id SEPARATOR ', ') AS materiais
FROM orcamentos o
LEFT JOIN orcamento_itens i ON i.orcamento_id = o.id
LEFT JOIN materiais m ON m.id = i.material_id
WHERE o.excluido_em IS NULL
GROUP BY o.id, o.nome_servico, o.cliente, o.data, o.margem, o.valor_sugerido;
