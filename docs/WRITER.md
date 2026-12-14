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
rede. O salvamento offline atual cobre **atualizações de documentos existentes
que já estejam em cache**; novas criações e exclusões offline ainda não são
suportadas.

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
  dos documentos protegidos na forma cifrada recebida do servidor.
- O modo cloud usa `cloud-app.ts` e `GitHubAppProvider`; o modo local continua
  usando filesystem e Git CLI. O frontend não recebe tokens GitHub: o backend
  troca a autenticação OAuth por uma sessão `HttpOnly/Secure/SameSite` e usa
  um token curto da instalação GitHub App, restrito ao repositório configurado.
- A lixeira recuperável sincronizada, exclusão offline, criação offline,
  movimentação/renomeação offline e uploads binários offline ainda não foram
  implementados.
- O PWA precisa ser servido em HTTPS (ou localhost no próprio dispositivo) para
  instalação. O shell offline não substitui uma implantação cloud acessível
  pelo tablet.
- O Digital Garden continua independente: Markdown no GitHub e publicação
  pelo workflow existente do GitHub Actions.

### Verificações automatizadas

O workflow de CI executa tipagem, testes de segurança, testes de navegador,
E2E de recuperação e salvamento, validação do PWA offline, sincronização manual
e conflito, build do Writer, build Astro e verificação de links. O `npm audit`
do repositório ainda reporta vulnerabilidades em dependências existentes e
bloqueia o gate final; consulte a execução atual do workflow antes de mesclar.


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

**Limitações atuais do modo cloud:** a sincronização aceita atualizações de
documentos existentes que foram baixados e armazenados localmente. Criação de
posts/projetos/capítulos, exclusões e lixeira sincronizada, renomeação/movimento,
uploads de imagens/anexos e alterações de proteção do projeto/documento ainda
não estão habilitados no cloud. Os controles correspondentes ficam ocultos.
Imagens e anexos já baixados continuam disponíveis offline; novos uploads e
recursos externos não são incluídos no download seletivo.
