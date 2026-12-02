-- =============================================================================
-- MazFlow · 09 · Configurações do sistema
--
-- Pares chave/valor que o administrador ajusta pela tela (PUT /api/admin/config).
-- Chaves usadas hoje:
--   dias_alerta  quantos dias antes do vencimento a conta aparece como
--                "vence em breve" (RF05.1). Inteiro de 1 a 30; padrão 3.
--
-- Sem linha gravada, o servidor usa o padrão (o db:migrar não insere dados).
-- Depende de: 01_usuarios.sql, 04_contas_fixas.sql
-- =============================================================================
USE mazflow;

CREATE TABLE IF NOT EXISTS configuracoes (
  chave           VARCHAR(40)   NOT NULL,
  valor           VARCHAR(200)  NOT NULL,
  atualizado_por  INT UNSIGNED  NULL COMMENT 'quem mudou por último (usuarios.id)',
  atualizado_em   DATETIME      NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (chave),
  CONSTRAINT fk_configuracoes_atualizador FOREIGN KEY (atualizado_por) REFERENCES usuarios (id) ON DELETE SET NULL
) ENGINE=InnoDB;

INSERT INTO configuracoes (chave, valor) VALUES ('dias_alerta', '3');

-- Contas pendentes e a situação de cada uma ("vence em breve" usa os dias de
-- alerta configurados; sem configuração, 3 dias).
CREATE OR REPLACE VIEW vw_contas_a_vencer AS
SELECT c.id, c.nome, c.valor, c.vencimento, DATEDIFF(c.vencimento, CURDATE()) AS dias_restantes,
       CASE WHEN c.vencimento < CURDATE() THEN 'vencida'
            WHEN c.vencimento <= CURDATE() + INTERVAL COALESCE(
                   (SELECT CAST(valor AS UNSIGNED) FROM configuracoes WHERE chave = 'dias_alerta'), 3) DAY
              THEN 'vence em breve'
            ELSE 'em dia' END AS situacao
FROM contas_fixas c
WHERE c.status = 'pendente';
