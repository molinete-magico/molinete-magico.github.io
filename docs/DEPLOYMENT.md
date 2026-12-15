# Deploy

Documentação sobre deploy e hospedagem.

## GitHub Pages

O site é hospedado no GitHub Pages, em um subcaminho do domínio de
usuário:

```
https://abms-ns.github.io/blog/
```

> O repositório é o `ABMS-NS.github.io` (domínio de usuário). O site
> **não** fica na raiz: vive na subpasta `blog/` dele.

### Configuração

1. Vá em **Settings > Pages** no repositório GitHub
2. Em **Source**, selecione **GitHub Actions**
3. O deploy acontece automaticamente a cada push na branch `main`

### Domínio Personalizado

Para usar um domínio próprio:

1. Compre o domínio
2. Configure DNS para apontar para GitHub Pages
3. Crie um arquivo `CNAME` em `apps/blog/public/` com seu domínio
4. Atualize `site` no `astro.config.ts` (o subcaminho `/blog/` continua)

## GitHub Actions

O workflow de deploy está em `.github/workflows/deploy-blog.yml`.

### Fluxo

```
push na branch main
    │
    ▼
GitHub Actions
    │
    ├── Instalar dependências (npm install)
    ├── Verificar tipos (npm run check)
    ├── Calcular URL: base=/blog/ e site=https://abms-ns.github.io
    ├── Build do Astro (npm run build)
    ├── Mover dist/ para dentro de uma pasta blog/
    └── Deploy para GitHub Pages (sobe a pasta blog/ sob a raiz)
```

### Sobre o `/blog/` e o base path

- O Astro usa `base=/blog/` para gerar URLs corretas
  (`/blog/posts/...`, `/blog/rss.xml`, etc.). Links escritos à mão usam
  o helper `withBase()` em `apps/blog/src/lib/paths.ts`.
- O GitHub Pages não tem "base path": o conteúdo do artefato é servido a
  partir da raiz do domínio. Por isso o workflow **move o build para
  dentro de `blog/`** antes do upload, e adiciona `.nojekyll`.
- `import.meta.env.BASE_URL` (injetado pelo Astro) vale `/blog/` no
  build; usamos ele também no RSS e no robots.txt.

### Quando acontece

- A cada push na branch `main`
- A cada PR merging na branch `main`

### O que NÃO acontece

- Posts com `draft: true` não são incluídos no build
- O Digital Garden não é migrado para a Vercel
- O deploy do blog não depende do Writer

## Writer V2 PWA — deploy na Vercel

O Writer V2 é hospedado separadamente do Digital Garden. O blog continua no
GitHub Pages, com Markdown como fonte oficial; a Vercel hospeda somente o
Writer/API cloud.

### Projeto e build

- Projeto: `writer-molinas`, conectado ao repositório
  `molinete-magico/molinete-magico.github.io`.
- Root Directory: raiz do repositório.
- Runtime: Node.js 22.
- Framework/runtime: Hono.
- Instalação: `npm ci`.
- Build: `npm run build:writer:vercel`, definido em `vercel.json`.
- O shell V2 abre em `/v2/`; manifest e Service Worker ficam na raiz para
  controlar o escopo do PWA.
- A branch de produção do Writer é `main`. O Digital Garden continua sendo
  publicado separadamente pelo GitHub Pages.

### Ambientes e branches

**Production**
- `GITHUB_REPO_OWNER=molinete-magico`
- `GITHUB_REPO_NAME=molinete-magico.github.io`
- `GITHUB_BRANCH=main`
- `WRITER_ALLOWED_GITHUB_USER=molinete-magico`
- `WRITER_APP_ORIGIN=https://writer-molinas.vercel.app`
- `GITHUB_OAUTH_CALLBACK_URL=https://writer-molinas.vercel.app/api/auth/github/callback`
- `GITHUB_APP_ID`, `GITHUB_APP_CLIENT_ID`, `GITHUB_INSTALLATION_ID` e
  `WRITER_SESSION_SECRET` cadastradas como variáveis de produção.

**Preview**
- As credenciais de preview permanecem limitadas à branch
  `feat/writer-pwa-offline`.
- `GITHUB_BRANCH=writer-pwa-preview-test` mantém a sincronização de testes
  isolada de `main`.
- Não altere a branch de conteúdo do preview para `main`.

O projeto ignora builds da branch `writer-pwa-preview-test`, que contém apenas
dados de teste e não a aplicação Writer V2. Isso evita deploys quebrados dessa
branch no projeto que hospeda o Writer.

### GitHub App e credenciais ainda necessárias para produção

A GitHub App já está instalada no repositório e a autenticação/sincronização
foram validadas no ambiente Preview. Para habilitar login em Production,
conclua estes dois passos:

1. Na configuração da GitHub App, adicione a callback URL
   `https://writer-molinas.vercel.app/api/auth/github/callback` à lista de
   callbacks. A callback de Preview deve permanecer cadastrada. O fluxo do
   Writer envia `redirect_uri`, então as duas URLs podem coexistir.
2. No projeto Vercel, crie as variáveis sensíveis de Production
   `GITHUB_APP_PRIVATE_KEY` e `GITHUB_APP_CLIENT_SECRET`, usando os valores
   da mesma GitHub App. Não cole esses valores em chats nem em arquivos do Git.

As demais variáveis de Production já foram configuradas. O segredo de sessão
de Production é próprio desse ambiente e não reutiliza o segredo de Preview.

As credenciais privadas nunca devem entrar em arquivos versionados, no bundle
do cliente ou no IndexedDB.

### Validação

- CI do commit final de preparação: tipagem, testes de segurança, browser/E2E,
  recuperação de salvamento, auditoria de dependências e builds do Writer,
  shell Vercel e blog aprovados.
- A sincronização autenticada real foi confirmada por commits assinados do
  Writer Bot na branch isolada `writer-pwa-preview-test`.
- Antes de considerar o login de Production concluído, validar o OAuth e uma
  sincronização real em `main` depois de cadastrar as duas credenciais e a
  callback acima.

## Build Local

Para testar o build localmente:

```bash
# Build
npm run build

# Visualizar resultado
npm run preview
```

O build gera a pasta `apps/blog/dist/` com o site estático.

## Problemas Comuns

### Build falha no typecheck

```bash
npm run check
```

Corrija os erros TypeScript antes de push.

### Imagens não aparecem

Verifique se as imagens estão na pasta correta do post e referenciadas corretamente no Markdown.

### Deploy não acontece

1. Verifique se o push foi para a branch correta
2. Verifique as GitHub Actions em **Actions** no repositório
3. Verifique se o Pages está configurado para **GitHub Actions**

### Site aparece 404

1. Verifique o `base` no `astro.config.ts` (padrão: `/blog/`)
2. Confirme que o workflow moveu o build para dentro de uma pasta `blog/`
   antes do upload de páginas
3. Verifique se o Pages está em **GitHub Actions** como source
