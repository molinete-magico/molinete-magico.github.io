# Writer V2 — configuração do preview PWA

Este documento descreve a configuração necessária para habilitar a autenticação GitHub no preview do Writer V2 hospedado na Vercel.

## Segurança do ambiente de teste

- Projeto Vercel: `writer-molinas`.
- Branch do código do preview: `feat/writer-pwa-offline`.
- Repositório de conteúdo usado pelo preview: `molinete-magico/molinete-magico.github.io`.
- Branch de conteúdo isolada: `writer-pwa-preview-test`, criada a partir de `main`.
- **Não altere `GITHUB_BRANCH` para `main` no preview.** A sincronização de teste deve permanecer na branch isolada.

O preview está protegido pela autenticação da equipe Vercel. A produção do Digital Garden não é alterada por esta implantação.

## Criar o GitHub App

Em GitHub → Settings → Developer settings → GitHub Apps:

1. Crie um GitHub App para o Writer.
2. Use como Homepage URL:
   `https://writer-molinas-git-feat-writer-pwa-offline-molinas1.vercel.app`
3. Configure o callback de autorização do usuário como:
   `https://writer-molinas-git-feat-writer-pwa-offline-molinas1.vercel.app/api/auth/github/callback`
4. Em Repository permissions, conceda:
   - Contents: Read and write.
   - Metadata: Read-only.
5. Não é necessário configurar webhook para o fluxo atual.
6. Instale o App somente no repositório `molinete-magico/molinete-magico.github.io`.
7. Gere uma private key e guarde-a em local seguro.

Anote o App ID, Client ID, Client Secret, Installation ID e o conteúdo da private key.

## Variáveis de ambiente na Vercel

Em Project Settings → Environment Variables, configure as variáveis abaixo para **Preview**, limitadas à branch Git `feat/writer-pwa-offline`:

| Variável | Valor |
| --- | --- |
| `GITHUB_APP_ID` | App ID do GitHub App |
| `GITHUB_APP_CLIENT_ID` | Client ID do GitHub App |
| `GITHUB_APP_CLIENT_SECRET` | Client Secret do GitHub App |
| `GITHUB_APP_PRIVATE_KEY` | Conteúdo completo da private key PEM |
| `GITHUB_INSTALLATION_ID` | ID da instalação no repositório |

As demais variáveis do preview já estão configuradas:

- `GITHUB_REPO_OWNER=molinete-magico`
- `GITHUB_REPO_NAME=molinete-magico.github.io`
- `GITHUB_BRANCH=writer-pwa-preview-test`
- `WRITER_ALLOWED_GITHUB_USER=molinete-magico`
- `WRITER_APP_ORIGIN=https://writer-molinas-git-feat-writer-pwa-offline-molinas1.vercel.app`
- `GITHUB_OAUTH_CALLBACK_URL=https://writer-molinas-git-feat-writer-pwa-offline-molinas1.vercel.app/api/auth/github/callback`
- `WRITER_SESSION_SECRET` já foi gerado e armazenado como variável sensível.

Não compartilhe Client Secret, private key ou session secret em mensagens, commits ou arquivos versionados.

Depois de salvar as cinco variáveis, faça um novo deployment de Preview da branch `feat/writer-pwa-offline`.

## Teste inicial

1. Abra o preview e entre com a conta GitHub autorizada.
2. Confirme que a biblioteca carrega.
3. Crie um documento de teste e confirme que ele aparece na fila local.
4. Faça a sincronização manual.
5. Confirme no GitHub que o commit foi feito em `writer-pwa-preview-test`, nunca em `main`.
6. Teste recarregar o Writer, abrir offline e verificar se o documento permanece disponível.

A branch de teste pode ser removida depois que a validação terminar e os dados de teste não forem mais necessários.
