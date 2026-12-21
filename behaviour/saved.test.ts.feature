Feature: Browser saved

  @UC-BROWSER-9
  Scenario: I rename and remove saved addresses
    When I rename and remove saved addresses
    Then the list reflects both changes
