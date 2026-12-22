const job = new URLSearchParams(location.search).get('job')

if (job) {
  import('./job.js').then((m) => m.runJob(job))
} else {
  Promise.all([import('react'), import('react-dom/client'), import('./App.jsx'), import('./styles.css')]).then(([React, ReactDOM, App]) => {
    ReactDOM.createRoot(document.getElementById('root')).render(React.createElement(App.default))
  })
}
