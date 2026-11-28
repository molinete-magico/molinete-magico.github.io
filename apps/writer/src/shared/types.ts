// Tipos compartilhados entre o servidor do Writer e o cliente.

// Frontmatter de um post. O schema é deliberadamente espelhado no
// content.config.ts do blog — se você mudar os campos aqui, atualize
// também a validação do Astro para manter tudo consistente.
export interface PostMeta {
  title: string;
  description: string;
  pubDate: string; // YYYY-MM-DD
  tags: string[];
  draft: boolean;
  updatedDate?: string;
  /** Posição vertical do enquadramento do banner: 0% topo, 50% centro, 100% base. */
  bannerPosition?: string;
  /** cover recorta o banner; fill estica para mostrar a imagem inteira. */
  bannerFit?: 'cover' | 'fill';
}

// Representação completa de um post como visto pelo editor.
export interface Post {
  /** Slug (id) que identifica o post: nome da pasta ou do arquivo. */
  id: string;
  /** Caminho relativo à raiz do repositório, ex: content/posts/x/index.md */
  path: string;
  /** Conteúdo Markdown (sem o frontmatter). */
  body: string;
  file: PostMeta;
}

// Forma de um item listado na biblioteca de posts.
export interface PostListItem {
  id: string;
  title: string;
  pubDate: string;
  draft: boolean;
  tags: string[];
  updatedDate?: string;
}

// Status do repositório Git, exibido na interface.
export interface GitStatus {
  branch: string;
  dirty: string[];
  behind: number;
  ahead: number;
  lastCommit: { hash: string; date: string; subject: string } | null;
}

// Metadados do catálogo de projetos, espelhados em content.config.ts.
export interface EncryptionMeta {
  version: 1;
  salt: string;
  verifier: { iv: string; ciphertext: string };
}

export interface ProjectMeta {
  title: string;
  type: 'rpg' | 'story';
  description: string;
  cover?: string;
  bannerPosition?: string;
  published: boolean;
  showHomepage: boolean;
  order: number;
  access?: EncryptionMeta;
  [key: string]: unknown;
}

export type ProjectDocumentKind = 'document' | 'chapter' | 'supplement';

export interface ProjectDocumentListItem {
  id: string;
  kind: ProjectDocumentKind;
  title: string;
  published: boolean;
  order: number;
  path: string;
}

export interface ProjectListItem {
  id: string;
  title: string;
  type: 'rpg' | 'story';
  description: string;
  published: boolean;
  cover?: string;
  documents: ProjectDocumentListItem[];
}

export interface Project {
  id: string;
  path: string;
  body: string;
  file: ProjectMeta;
  documents: ProjectDocumentListItem[];
}

export interface ProjectDocumentMeta {
  title: string;
  encryption?: EncryptionMeta;
  published: boolean;
  order: number;
  /** URL de um vídeo do YouTube sugerido como trilha sonora da leitura. */
  youtubeMusic?: string;
  [key: string]: unknown;
}

export interface ProjectDocument {
  projectId: string;
  id: string;
  kind: ProjectDocumentKind;
  path: string;
  body: string;
  file: ProjectDocumentMeta;
}
