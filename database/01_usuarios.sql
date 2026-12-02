-- =============================================================================
-- MazFlow · 01 · Usuários (login do sistema)
--
-- Ninguém escolhe o próprio papel: o cadastro entra como 'pendente' e o dono
-- (administrador) aprova, definindo se a pessoa é administrador ou funcionário.
-- O e-mail configurado em DONO_EMAIL no servidor vira administrador sozinho
-- no primeiro cadastro.
--
-- Senhas: o servidor grava só o hash scrypt (formato scrypt$N$r$p$sal$hash).
-- Nunca grave senha em texto puro aqui.
-- =============================================================================
USE mazflow;

CREATE TABLE IF NOT EXISTS usuarios (
  id               INT UNSIGNED  NOT NULL AUTO_INCREMENT,
  nome             VARCHAR(120)  NOT NULL,
  email            VARCHAR(190)  NOT NULL COMMENT 'sempre minúsculo; é o login',
  senha_hash       VARCHAR(255)  NOT NULL COMMENT 'scrypt',
  papel            ENUM('administrador','funcionario') NOT NULL DEFAULT 'funcionario',
  status           ENUM('pendente','ativo','recusado','desativado') NOT NULL DEFAULT 'pendente',
  aprovado_por     INT UNSIGNED  NULL,
  aprovado_em      DATETIME      NULL,
  ultimo_login_em  DATETIME      NULL,
  criado_em        DATETIME      NOT NULL DEFAULT CURRENT_TIMESTAMP,
  atualizado_em    DATETIME      NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_usuarios_email  (email),
  KEY ix_usuarios_status (status),
  CONSTRAINT fk_usuarios_aprovador FOREIGN KEY (aprovado_por) REFERENCES usuarios (id) ON DELETE SET NULL
) ENGINE=InnoDB;

-- -----------------------------------------------------------------------------
-- Ferramenta de migração (usada pelos arquivos 02 a 09).
--
-- O MySQL 8 não tem "ADD COLUMN IF NOT EXISTS". Esta procedure confere em
-- information_schema se a coluna já existe; se não existir, roda o ALTER TABLE
-- informado e, se houver, um comando seguinte (ex.: preencher a coluna nova).
-- Assim "npm run db:migrar" atualiza bancos antigos sem apagar nada e pode
-- rodar quantas vezes quiser.
-- -----------------------------------------------------------------------------
DELIMITER $$

DROP PROCEDURE IF EXISTS sp_migrar_coluna $$
CREATE PROCEDURE sp_migrar_coluna(
  IN p_tabela    VARCHAR(64),
  IN p_coluna    VARCHAR(64),
  IN p_alteracao TEXT,
  IN p_depois    TEXT
)
  MODIFIES SQL DATA
BEGIN
  IF NOT EXISTS (SELECT 1 FROM information_schema.COLUMNS
                  WHERE TABLE_SCHEMA = DATABASE()
                    AND TABLE_NAME = p_tabela
                    AND COLUMN_NAME = p_coluna) THEN
    SET @mz_sql = p_alteracao;
    PREPARE mz_cmd FROM @mz_sql;
    EXECUTE mz_cmd;
    DEALLOCATE PREPARE mz_cmd;
    IF p_depois IS NOT NULL THEN
      SET @mz_sql = p_depois;
      PREPARE mz_cmd FROM @mz_sql;
      EXECUTE mz_cmd;
      DEALLOCATE PREPARE mz_cmd;
    END IF;
  END IF;
END $$

DELIMITER ;
