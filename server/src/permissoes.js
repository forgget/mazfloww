// Quem pode fazer o quê (RN08 / RF09).
//
//   Funcionário:    lê os dados, registra lançamentos e salva orçamentos.
//   Administrador:  tudo — editar/apagar lançamentos, contas fixas, apagar
//                   orçamentos, materiais, usuários e configurações.
//
// O papel é lido do banco a cada requisição (junto com a sessão), então uma
// mudança de papel vale na hora, sem a pessoa precisar sair e entrar.

export const SEM_SESSAO = { erro: "sem_sessao", mensagem: "Entre novamente." };
export const SESSAO_EXPIRADA = { erro: "sessao_expirada", mensagem: "Sua sessão expirou por inatividade. Entre novamente." };
export const SEM_PERMISSAO = { erro: "sem_permissao", mensagem: "Somente o administrador pode fazer isso." };

// Resposta 401 certa para quem não está logado.
export function recusarSemSessao(req, res) {
  return res.status(401).json(req.sessaoExpirada ? SESSAO_EXPIRADA : SEM_SESSAO);
}

export function exigirLogin(req, res, next) {
  if (!req.usuario) return recusarSemSessao(req, res);
  next();
}

export function exigirAdmin(req, res, next) {
  if (!req.usuario) return recusarSemSessao(req, res);
  if (req.usuario.papel !== "administrador") return res.status(403).json(SEM_PERMISSAO);
  next();
}
