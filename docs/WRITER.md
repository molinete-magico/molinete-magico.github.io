# Writer

Ferramenta pessoal para escrever, editar e publicar conteúdo.

## O que é

O Writer é um **app web que roda localmente** no seu computador:

- um servidor Hono (Node.js) que manipula os arquivos Markdown e executa Git;
- uma interface com editor CodeMirror, preview e biblioteca de posts.

Ele não é uma página `/admin` do blog — é uma aplicação independente em
`apps/writer/`, executada à parte do site.

```
npm run writer
# abre em http://localhost:4322
```

## Arquitetura

```
Navegador (localhost:4322)
   │  API JSON (fetch)
   ▼
Hono (server)
   ├── content.ts   → lê/escreve arquivos em content/
   └── git.ts       → executa git add/commit/push via CLI
                        │
                        ▼
               Git instalado na sua máquina
               (usa as credenciais do sistema)
```

### Tecnologias

| Parte      | Escolha            | Por quê                                    |
|------------|--------------------|---------------------------------------------|
| Servidor   | Hono + TypeScript  | leve, sem build manual (tsx)                |
| Editor     | CodeMirror 6       | markdown, realce de sintaxe, atalhos        |
| Preview    | marked + DOMPurify | renderização no navegador + sanitização     |
| Bundle     | esbuild pré-compilado | cliente servido do disco (dist/client), boot sem compilação |

### Arquivos

```
apps/writer/
├── src/
│   ├── server/
│   │   ├── index.ts      → rotas HTTP (posts, git, config)
│   │   ├── content.ts    → CRUD dos posts + frontmatter
│   │   ├── git.ts        → operações Git
│   │   ├── fs.ts         → caminhos (content/, repo, client)
│   │   └── standalone.ts → entry de execução (npm dev / bundle CJS)
│   ├── client/
│   │   ├── main.ts       → interface (editor, preview, lista)
│   │   └── styles.css    → visual
│   └── shared/
│       └── types.ts      → tipos Post, GitStatus, etc.
├── build.mjs             → build do bundle CJS (writer.cjs)
├── package.json
└── tsconfig.json
```

## Como usar

### Criar um post

1. Clique em **+ Novo**.
2. Digite o título (gera a pasta `content/posts/YYYY-MM-DD-titulo/`).
3. Escreva em Markdown no painel esquerdo.
4. Veja o resultado no **Preview**.
5. Adicione tags (Enter para confirmar).
6. Clique em **Salvar** (grava no disco) ou **Publicar**.

### Publicar

"Publicar" faz, em sequência:

1. grava o arquivo (com `draft: false`);
2. `git add content/`;
3. `git commit -m "post: <título>"`;
4. `git push`.

Depois disso o GitHub Actions reconstrói o site automaticamente.

> O Writer não "envia para um banco": ele registra uma nova versão dos
> arquivos Markdown no Git. O site é derivado desses arquivos.

### Rascunhos

- Post criado nasce como rascunho (`draft: true`).
- Rascunhos **não aparecem** no site.
- O painel do Git mostra alterações locais pendentes.

### Duplicar / Excluir

Passe o mouse sobre um post na lista para ver os botões de duplicar (⧉) e
excluir (×). Excluir remove arquivos e imagens da pasta do post.

### Imagens

1. Clique em **+ imagem** no painel Markdown.
2. Escolha um arquivo.
3. O Writer salva a imagem na **pasta do post** e insere
   `![nome](imagem.png)` no Markdown.

Imagens viajam junto com o post no Git.

### Atalhos

| Atalho      | Ação         |
|-------------|--------------|
| `Ctrl+S`    | Salvar no disco |
| `Ctrl+B`    | Negrito (CodeMirror) |
| `Ctrl+K`    | Link (CodeMirror) |
| `Ctrl+Z/Y`  | Desfazer/refazer |

### Autosave

Enquanto você digita, o conteúdo de recuperação é guardado no `localStorage` e no IndexedDB do navegador. A cópia síncrona em `localStorage` preserva a recuperação imediata; o IndexedDB fornece armazenamento estruturado e persistente entre reinicializações. Se a janela fechar sem salvar, o Writer oferece o conteúdo de volta ao reabrir.

## Git

O Writer **não guarda credenciais**. Ele apenas executa o Git CLI:

- **SSH** → usa sua chave SSH (`~/.ssh`).
- **HTTPS** → usa o credential helper do Git (ex.: `gh auth`).

Para autenticar o repositório pela primeira vez:

```bash
# se ainda não tem o GitHub CLI:
gh auth login

# ou configure um remote HTTPS/SSH
git remote add origin git@github.com:seu-usuario/seu-repositorio.git
```

### Garantia de segurança

- Nenhum token entra no código, no frontend ou no repositório.
- `git push --dry-run` é usado para checar a autenticação sem enviar nada.
- Se o push falhar (sem remote, sem login), o erro do Git aparece na
  interface, sem quebra do app.

### O que o painel Git mostra

- branch atual;
- quantos arquivos de `content/` estão modificados;
- commits à frente/atrás do remoto;
- último commit.

## Porta e configuração

- Padrão: `4322`.
- Para mudar: `WRITER_PORT=5000 npm run writer`.

## Build de produção

```bash
npm run build --workspace=apps/writer   # gera dist/client/ + dist/writer.cjs
WRITER_PORT=4322 node apps/writer/dist/writer.cjs
```

O bundle CJS (`writer.cjs`) empacota o servidor inteiro e pode ser executado
com `node`.

## Como alterar o editor

- Tema do editor: `editorTheme` em `src/client/main.ts`.
- Extensões do CodeMirror: lista em `extensions` dentro de `createEditor()`.
- Estilo da interface: `src/client/styles.css` (variáveis de claro/escuro).

## Estado do Writer V2 PWA

A interface V2 possui manifest, ícone e Service Worker. Após a primeira visita
online, o shell (`/v2`, JavaScript, CSS e ícone) fica em Cache Storage. O
Service Worker não usa `skipWaiting`, para não substituir o shell de uma aba
que ainda esteja aberta durante a escrita.

### Dados locais e recuperação

O banco IndexedDB `writer-v2-local` usa schema version 2 e tem stores para
catálogo, documentos, assets, operações, lixeira, metadados e recuperação.
A recuperação de emergência é escrita no IndexedDB e também mantém a cópia
legada em `localStorage`; a leitura continua compatível com recuperações
antigas.

A área de configurações exibe uma estimativa de uso/quota e o estado da
persistência do armazenamento. O botão de persistência solicita ao navegador
que proteja os dados contra limpeza automática, mas o navegador pode negar o
pedido. Isso não substitui backups no GitHub.

### Biblioteca offline seletiva (texto)

No menu de um post existe **Salvar texto offline**. No menu de um projeto existe
**Salvar textos do projeto offline**, que guarda o projeto e os documentos
listados (capítulos e suplementos). As operações registram uma seleção local
no IndexedDB e têm ação de remoção que não apaga o conteúdo remoto. A remoção é
bloqueada quando há operações locais pendentes para os recursos selecionados.

O cliente também mantém cópias das respostas JSON de catálogo e documentos já
consultados. Assim, conteúdos previamente carregados podem ser reabertos sem
rede. A edição offline cobre atualizações de documentos baixados e também a criação
de posts, projetos, capítulos e suplementos no modo cloud. Novas criações são
registradas como operações `create` com SHA-base nulo; permanecem locais até
a sincronização manual e sobrevivem a reload/reabertura da aplicação.

Exclusões no modo cloud são lógicas inicialmente: posts, projetos e documentos
Markdown vão para a lixeira IndexedDB com snapshot completo, caminho e SHA-base.
A sincronização manual valida novamente a versão remota e aplica o lote Git de
exclusões. Projetos são tratados como grupo; um conflito em qualquer arquivo
bloqueia a exclusão parcial dos demais. Antes do envio, restaurar cancela as
exclusões pendentes. Depois do envio, restaurar cria operações novas para
recolocar os arquivos no GitHub. Itens excluídos remotamente ficam recuperáveis
por 30 dias. Imagens e anexos binários não são apagados durante a exclusão de
projetos nesta etapa, para evitar remover recursos compartilhados sem uma
análise global de referências.

**Importante:** a seleção baixa imagens locais referenciadas em Markdown
e tags `img` de posts, projetos e documentos, além do banner conhecido do post
e da capa do projeto quando disponíveis. Os binários são armazenados como
`Blob` no IndexedDB, preservando MIME type e bytes originais (incluindo GIF).
Corpos protegidos permanecem cifrados e suas referências de imagem não são
inspecionadas antes do desbloqueio. Recursos externos e anexos de download
ainda não são baixados recursivamente; esses links continuam dependendo da rede.

### Fila e sincronização manual

Quando um documento existente e armazenado localmente é salvo sem conexão, o
Writer atualiza a cópia IndexedDB e registra uma operação persistente. A fila
sobrevive ao reload. A sincronização só começa quando o usuário aciona
**Sincronizar pendências offline**; eventos de reconexão não iniciam commits.

Para cada atualização, o Writer consulta o documento remoto e compara corpo e
metadados com a versão-base local. Se houver divergência, não envia a alteração
e guarda as duas versões como conflito. A configuração permite comparar os
textos e escolher explicitamente **Manter local** ou **Usar remota**. A escolha
local atualiza a base conhecida e exige nova sincronização; a escolha remota
remove a operação divergente e atualiza a cópia local.

Quando não há conflito, as alterações são enviadas ao backend selecionado.
No modo cloud, `/api/sync` valida novamente os SHAs-base e usa a GitHub App
para criar blobs, uma tree e um commit na branch configurada (por padrão,
`main`). O update da referência não usa force; se a branch avançar em
concorrência, o GitHub rejeita a operação e os dados locais permanecem na fila.
No modo local, o Writer continua usando o Git CLI da máquina. A fila só é
removida depois da confirmação da operação remota.

### Segurança e limitações

- O módulo AES-GCM/PBKDF2 existente foi preservado; o cache guarda respostas
  dos documentos protegidos na forma cifrada recebida do servidor. Documentos
  sem proteção própria ficam em texto legível no IndexedDB do perfil do navegador:
  o PWA não aplica criptografia automática a todo o conteúdo armazenado offline.
  Em dispositivos compartilhados, proteja a conta e o acesso ao sistema; a sessão
  offline permite reabrir cópias já baixadas sem consultar o servidor.
- O modo cloud usa `cloud-app.ts` e `GitHubAppProvider`; o modo local continua
  usando filesystem e Git CLI. O frontend não recebe tokens GitHub: o backend
  troca a autenticação OAuth por uma sessão `HttpOnly/Secure/SameSite` e usa
  um token curto da instalação GitHub App, restrito ao repositório configurado.
- A criação offline, a lixeira Markdown e a fila de uploads binários estão
  implementadas no modo cloud. Imagens de posts/projetos/documentos, banners e
  anexos de download entram na fila local e só são publicados pelo comando de
  sincronização manual. Cada arquivo pode ter até 2 MB; lotes grandes são
  reduzidos no cliente para respeitar o limite HTTP. GIF mantém os bytes
  originais; os demais formatos de imagem aceitos são preparados em WebP quando
  possível. O backend rejeita caminhos fora das pastas permitidas e não
  sobrescreve arquivos existentes.
- Renomeação/movimentação cloud, alterações cloud de proteção de documentos,
  downloads recursivos de anexos externos e exclusão/limpeza de binários ainda
  estão pendentes.
- O PWA precisa ser servido em HTTPS (ou localhost no próprio dispositivo) para
  instalação. O shell offline não substitui uma implantação cloud acessível
  pelo tablet.
- O Digital Garden continua independente: Markdown no GitHub e publicação
  pelo workflow existente do GitHub Actions.

### Verificações automatizadas

O workflow de CI executa tipagem, testes de segurança, testes de navegador,
E2E de recuperação/salvamento/criação e lixeira, validação do PWA offline,
sincronização manual e conflitos, builds do Writer e Astro e verificação de
links. A atualização recente do lockfile passou por `npm ci` e
`npm audit --audit-level=moderate` sem vulnerabilidades. A auditoria final
do commit mais recente da aplicação ainda precisa ser confirmada pela Actions.


### Modo cloud e implantação Vercel

O modo cloud usa o Hono exportado em `index.ts` na raiz do repositório.
O diretório `public/` é gerado pelo comando `npm run build:writer:vercel`:
ele recebe o shell V2, os bundles, o manifest, o ícone e o Service Worker.
O Digital Garden continua no GitHub Pages; não é transferido para a Vercel.

O backend cloud exige uma GitHub App instalada somente no repositório do
Digital Garden e as variáveis de `.env.example`: OAuth client ID/secret,
callback URL, usuário autorizado, segredo de sessão, App ID, chave privada,
installation ID, owner/repo/branch e origem pública do Writer. O token de
instalação solicitado pelo backend pede somente `contents: write` e
`metadata: read` para o repositório configurado.

O código de implantação está preparado, mas não há ainda projeto Vercel
conectado a este repositório nem variáveis de ambiente cloud configuradas.
A primeira publicação requer criar/linkar o projeto Vercel, configurar as
variáveis e instalar a GitHub App. Nenhum deploy foi declarado ou realizado.

No modo cloud, o botão **Preparar sincronização** salva localmente as alterações
e, no caso de posts, troca o estado de rascunho para publicado na fila. Ele não
envia o commit sozinho. A publicação ao site acontece depois que o usuário
aciona **Sincronizar pendências offline**; o commit em `main` então dispara o
workflow existente do GitHub Actions.

**Limitações atuais do modo cloud:** criação de posts/projetos/capítulos e
suplementos, edição offline de documentos baixados, sincronização manual de
atualizações e exclusões Markdown por lixeira recuperável e fila manual de
uploads de imagens/anexos estão habilitadas. Uploads aceitam arquivos de até
2 MB por item e não substituem silenciosamente caminhos existentes. Continuam
pendentes renomeação/movimentação cloud, alterações cloud de proteção de
documentos e download recursivo de anexos externos. A exclusão de projeto não
remove binários; eles permanecem no repositório para proteger recursos que
podem ser compartilhados. Imagens e anexos que já foram baixados continuam
disponíveis offline.


### Backend cloud e implantação Vercel

O backend cloud fica em `apps/writer/src/server/cloud-app.ts`, e o
entrypoint `index.ts` da raiz exporta a aplicação Hono para a Vercel.
`npm run build:writer:vercel` gera o shell PWA em `public/`; esse diretório
é saída de build. O Digital Garden permanece no GitHub Pages.

A autenticação usa a autorização da GitHub App. O servidor valida
`WRITER_ALLOWED_GITHUB_USER` e emite uma sessão assinada em cookie
`HttpOnly`, `Secure` e `SameSite=Lax`. O navegador não recebe o token de
instalação nem a chave privada. O provider solicita um token limitado ao
repositório configurado, com `Contents: Read and write` e `Metadata: Read`.

Variáveis necessárias (consulte também `.env.example`):

- `GITHUB_APP_CLIENT_ID` e `GITHUB_APP_CLIENT_SECRET`: credenciais OAuth.
- `GITHUB_OAUTH_CALLBACK_URL`: callback HTTPS da aplicação.
- `GITHUB_APP_ID`, `GITHUB_APP_PRIVATE_KEY` e `GITHUB_INSTALLATION_ID`.
- `WRITER_ALLOWED_GITHUB_USER`: conta autorizada.
- `WRITER_SESSION_SECRET`: segredo aleatório com pelo menos 32 caracteres.
- `GITHUB_REPO_OWNER`, `GITHUB_REPO_NAME` e `GITHUB_BRANCH`.
- `WRITER_APP_ORIGIN`: origem HTTPS exata, sem caminho.

A GitHub App deve ser instalada somente no repositório do Digital Garden.
Esses valores devem existir apenas como variáveis/segredos do ambiente de
deploy, nunca no frontend, no IndexedDB ou em arquivos versionados.

**Estado da implantação:** o código e o build para Vercel estão preparados,
mas ainda não há confirmação de projeto Vercel conectado, variáveis
configuradas ou deploy publicado. A implantação continua sendo uma etapa
separada; não deve ser considerada concluída apenas porque o build funciona.
