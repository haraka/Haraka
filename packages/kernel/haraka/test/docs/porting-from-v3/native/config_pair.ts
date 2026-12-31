import { definePlugin, reject } from 'haraka'

export default definePlugin({
  name: 'config_pair',
  config: {
    file: 'config_pair.ini',
    schema: {
      main: { enabled: 'bool=true', strict: 'bool=false', max: 'int=3', words: 'list=' },
      routes: 'map<string>',
    },
    files: {
      excludes: { file: 'config_pair.excludes', format: 'list' },
      banner: { file: 'config_pair.banner', format: 'value' },
    },
  },
  hooks: {
    mail(ctx) {
      const { main, routes, files } = ctx.config
      return reject(550, '5.7.1', JSON.stringify({ main, routes, excludes: files.excludes, banner: files.banner }))
    },
  },
})
