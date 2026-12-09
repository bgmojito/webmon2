// ============================================================
// WebMon - Interface Web
// ============================================================
//
// Ce fichier gere :
// - la navigation entre les vues (Dashboard / Tâches)
// - l'ancienne liste de taches WebMon
//
// Le dashboard des conteneurs est dans dashboard.js.
//
// ============================================================


// ============================================================
// CONFIGURATION
// ============================================================

const API = '/api';


// ============================================================
// ELEMENTS DE LA PAGE HTML
// ============================================================

// Ancienne gestion des taches
const list = document.getElementById('list');
const form = document.getElementById('form');
const input = document.getElementById('title');
const emptyState = document.getElementById('empty-state');


// ============================================================
// OUTIL DE SECURITE HTML
// ============================================================

// Empêche qu'un nom de conteneur ou une autre valeur provenant
// de Docker puisse être interprétée comme du code HTML.
function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}


// ============================================================
// ANCIENNE LISTE DE TACHES WEBMON
// ============================================================
//
// On la conserve encore pour ne pas supprimer une partie
// du projet d'origine pendant le développement.
// Elle pourra être retirée plus tard.
// ============================================================

async function loadTasks() {

  if (!list) {
    return;
  }

  try {

    const response = await fetch(`${API}/tasks`, {
      cache: 'no-store'
    });

    if (!response.ok) {
      throw new Error('Impossible de charger les tâches');
    }

    const tasks = await response.json();


    // Des tâches existent.
    if (tasks.length > 0) {

      if (emptyState) {
        emptyState.classList.add('hidden');
      }

      list.innerHTML = tasks.map(task => `

        <li class="${task.done ? 'done' : ''}">

          <label class="task-content">

            <input
              type="checkbox"
              ${task.done ? 'checked' : ''}
              onchange="window.toggleTask(${task.id}, this.checked)"
            >

            <span>
              ${escapeHtml(task.title)}
            </span>

          </label>

          <button
            class="btn-delete"
            onclick="window.deleteTask(${task.id})"
            aria-label="Supprimer"
          >
            ×
          </button>

        </li>

      `).join('');

      return;
    }


    // Aucune tâche.
    list.innerHTML = '';

    if (emptyState) {

      emptyState.classList.remove('hidden');

      emptyState.innerHTML =
        '<p>Aucune tâche en cours.</p>';
    }

  } catch (error) {

    console.error(
      'Erreur lors du chargement des tâches :',
      error
    );

    if (emptyState) {

      emptyState.classList.remove('hidden');

      emptyState.innerHTML =
        '<p>Impossible de charger les tâches.</p>';
    }
  }
}


// ============================================================
// MODIFICATION D'UNE TACHE
// ============================================================

window.toggleTask = async function(id, done) {

  try {

    const response = await fetch(`${API}/tasks/${id}`, {

      method: 'PATCH',

      headers: {
        'Content-Type': 'application/json'
      },

      body: JSON.stringify({
        done
      })
    });

    if (!response.ok) {
      throw new Error('Erreur de modification');
    }

    await loadTasks();

  } catch (error) {

    console.error(
      'Erreur lors de la modification de la tâche :',
      error
    );
  }
};


// ============================================================
// SUPPRESSION D'UNE TACHE
// ============================================================

window.deleteTask = async function(id) {

  try {

    const response = await fetch(`${API}/tasks/${id}`, {
      method: 'DELETE'
    });

    if (!response.ok) {
      throw new Error('Erreur de suppression');
    }

    await loadTasks();

  } catch (error) {

    console.error(
      'Erreur lors de la suppression de la tâche :',
      error
    );
  }
};


// ============================================================
// CREATION D'UNE TACHE
// ============================================================

if (form && input) {

  form.addEventListener('submit', async event => {

    event.preventDefault();

    const title = input.value.trim();

    if (!title) {
      return;
    }

    try {

      const response = await fetch(`${API}/tasks`, {

        method: 'POST',

        headers: {
          'Content-Type': 'application/json'
        },

        body: JSON.stringify({
          title
        })
      });

      if (!response.ok) {
        throw new Error('Erreur de création');
      }

      input.value = '';

      await loadTasks();

    } catch (error) {

      console.error(
        'Erreur lors de la création de la tâche :',
        error
      );
    }
  });
}


// ============================================================
// NAVIGATION ENTRE LES VUES
// ============================================================
//
// #dashboard (par défaut) ou #taches dans l'URL.
// ============================================================

function showView(event) {

  const view = location.hash === '#taches' ? 'tasks' : 'dashboard';

  document.querySelectorAll('.view').forEach(section => {
    section.classList.toggle('hidden', section.id !== `view-${view}`);
  });

  document.querySelectorAll('.tab').forEach(tab => {

    if (tab.dataset.view === view) {
      tab.setAttribute('aria-current', 'page');
    } else {
      tab.removeAttribute('aria-current');
    }
  });

  if (view === 'tasks') {
    loadTasks();
  }

  // Au changement de vue, le dashboard s'actualise aussitôt.
  if (event) {
    window.dispatchEvent(new CustomEvent('webmon:view', { detail: view }));
  }
}

window.addEventListener('hashchange', showView);


// ============================================================
// DEMARRAGE
// ============================================================

showView();
