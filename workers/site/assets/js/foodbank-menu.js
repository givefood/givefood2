// The food bank pages' side menu (wfbn/foodbank/includes/menu.njk).
//
// On phones css/wfbn.css hides every menu item but the current one and
// shows a burger button. Tapping the burger shows all the items and hides
// the burger. There's no way to fold it back up: the next tap is on a menu
// link, which goes to another page anyway.
//
// Scoped to .foodbank-menu because the admin has its own .navbar-burger,
// which static/js/admin.js handles.
document.addEventListener('DOMContentLoaded', () => {
    const menu = document.querySelector(".foodbank-menu");
    if (!menu) return;
    const burgerMenu = menu.querySelector(".navbar-burger");
    const menuItems = menu.querySelectorAll("li a");
    if (!burgerMenu) return;

    burgerMenu.addEventListener('click', function () {
        for (const menuItem of menuItems) {
            menuItem.style.display = 'block';
        }
        burgerMenu.style.display = 'none';
    });
});
