exports.register = function () {
  this.load_config()
  this.register_hook('mail', 'show')
}

exports.load_config = function () {
  this.cfg = this.config.get('config_pair.ini', { booleans: ['+main.enabled', '-main.strict'] }, () =>
    this.load_config(),
  )
  this.excludes = this.config.get('config_pair.excludes', 'list')
  this.banner = this.config.get('config_pair.banner', 'value')
}

exports.show = function (next) {
  const { main, routes } = this.cfg
  next(DENY, JSON.stringify({ main, routes, excludes: this.excludes, banner: this.banner }))
}
