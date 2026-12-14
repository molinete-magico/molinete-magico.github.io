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

## Writer V2 PWA — preparação de deploy na Vercel

O Writer agora possui uma implementação cloud separada do servidor local.
A intenção é hospedar somente o Writer/API na Vercel; o Digital Garden
continua no GitHub Pages, com Markdown como fonte oficial.

### Estrutura de deploy

- O projeto Vercel deve usar a raiz deste repositório como **Root Directory**.
- O `index.ts` da raiz exporta o Hono cloud app.
- O `vercel.json` define `npm ci` e `npm run build:writer:vercel`.
- O build gera os arquivos estáticos do PWA em `public/` (diretório ignorado pelo Git).
- A versão do Node.js do projeto Vercel deve ser 22, alinhada ao CI.
- O shell abre em `/v2/`; o manifest e o Service Worker ficam na raiz para controlar o escopo PWA.

### Configuração externa obrigatória

1. Criar uma GitHub App para o Writer e habilitar o fluxo de autorização do usuário.
2. Definir a callback URL como `https://SEU-DOMINIO/api/auth/github/callback`.
3. Conceder à App somente as permissões de repositório **Contents: Read and write** e **Metadata: Read**.
4. Instalar a App somente em `molinete-magico/molinete-magico.github.io`.
5. Criar um projeto Vercel na raiz do repositório e adicionar as variáveis descritas em `.env.example`.
6. Configurar `WRITER_APP_ORIGIN` com a origem HTTPS exata, sem caminho.
7. Usar uma chave forte para `WRITER_SESSION_SECRET` (por exemplo, gerar com `openssl rand -base64 48`).

As variáveis contêm credenciais privadas da GitHub App. Devem ser cadastradas
somente no painel de Environment Variables da Vercel; nunca em arquivos
versionados, no bundle do cliente ou no IndexedDB.

### Limitações desta preparação

O código e o build estão preparados, mas ainda não há projeto Vercel criado,
domínio configurado, GitHub App instalada ou variáveis de ambiente fornecidas.
Portanto, **não existe deploy cloud confirmado**. A branch de implementação
permanece em Draft até terminar a validação, configurar as credenciais e
concluir o fluxo de criação/remoção/upload que ainda não está suportado no
modo cloud.

O modo cloud sincroniza atualizações de documentos existentes já baixados.
Criação de posts/projetos/capítulos, lixeira, renomeação/movimentação e
uploads binários ainda não estão implementados nesse provider.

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
