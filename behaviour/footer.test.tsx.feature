Feature: Browser footer

  @UC-BROWSER-7
  Scenario: I enter an address in the footer
    When I enter an address in the footer
    Then the viewer opens it

  @UC-BROWSER-8
  Scenario: I press footer navigation controls
    When I press footer navigation controls
    Then the page receives the matching navigation
