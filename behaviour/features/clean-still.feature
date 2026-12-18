Feature: A still page is shown clean
  While a page moves, Browser shows it lighter so it keeps up; once it has stopped, its picture is taken again clean, so fine detail is as the page draws it.

  Scenario: A page that has stopped moving is shown with its fine detail
    Given Browser shows the noise page
    Then the noise is drawn within 4 grey levels of the page's own, within 3 seconds
