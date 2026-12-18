import packageJson from '../../package.json';

export const APP_VERSION = packageJson.version;

// Marcador público de comportamento: inteiro que só cresce, para
// conferir de fora se a versão servida já traz uma mudança, mesmo
// quando o número da versão não muda. Incremente a cada mudança de
// comportamento relevante. Não expõe nenhuma configuração.
export const BEHAVIOR_VERSION = 2;
