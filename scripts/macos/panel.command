#!/usr/bin/env zsh
# Double-click to start the panel and open the browser. Usage from a terminal: panel.command {start|stop|restart|status|open|logs}
exec node "${0:A:h}/../../bin/panel.js" "${1:-open}"
